import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { loadTask, relatedOf } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { runDupReport } from "../../src/commands/dup-report";
import { postNewTask } from "../../src/server/api";
import { ZONES, type RequestContext } from "../../src/core/context";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-newdups-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function dupReviewEvents(taskId?: string): Array<Record<string, unknown>> {
  const db = getDb();
  try {
    const rows = (taskId
      ? db.query("SELECT command, task_id, detail FROM events WHERE command='dup_review' AND task_id=?").all(taskId)
      : db.query("SELECT command, task_id, detail FROM events WHERE command='dup_review'").all()) as { command: string; task_id: string; detail: string }[];
    return rows.map((r) => ({ taskId: r.task_id, ...(JSON.parse(r.detail) as Record<string, unknown>) }));
  } finally { db.close(); }
}

function withCapturedStderr<T>(fn: () => T): { errors: string[]; outs: string[]; result: T } {
  const errors: string[] = [];
  const outs: string[] = [];
  const origErr = console.error;
  const origOut = console.log;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  console.log = (...args: unknown[]) => { outs.push(args.join(" ")); };
  try {
    return { errors, outs, result: fn() };
  } finally {
    console.error = origErr;
    console.log = origOut;
  }
}

const SEED = {
  project: "photon",
  title: "Boundary matcher incorrectly matches substrings",
  description: "The search dialog matcher over-matches tokens it should not.",
};
const DUP = {
  project: "photon",
  title: "Search matcher over-matches tokens",
  description: "The dialog matcher flags tokens that are unrelated.",
};

test("plain intake with a medium/high match is refused before creation, naming the candidate and the three choices", () => {
  const existing = runNew("bug", SEED);
  let message = "";
  withCapturedStderr(() => { try { runNew("bug", DUP); } catch (e) { message = (e as Error).message; } });

  expect(message).toContain(existing);
  expect(message).toContain(`--dup-reuse ${existing}`);
  expect(message).toContain(`--dup-related ${existing}`);
  expect(message).toContain("--dup-new");
  const db = getDb();
  try {
    expect((db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(1);
  } finally { db.close(); }
});

test("--dup-new alone (no --dup-check=review) creates and records create_new", () => {
  runNew("bug", SEED);
  const id = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-new": true })).result;
  expect(id).toBe("QA-0002");
  const events = dupReviewEvents(id);
  expect(events.length).toBe(1);
  expect(events[0].disposition).toBe("create_new");
  expect(["high", "medium"]).toContain(String(events[0].scoreBucket));
});

test("--dup-reuse alone appends the new title and description as a comment on the existing task and creates nothing", () => {
  const existing = runNew("bug", SEED);
  const { result } = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-reuse": existing }));
  expect(result).toBe(existing);
  const db = getDb();
  try {
    expect((db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(1);
  } finally { db.close(); }
  const body = loadTask(existing).body;
  expect(body).toContain(DUP.title);
  expect(body).toContain(DUP.description);
  expect(dupReviewEvents(existing)[0].disposition).toBe("reuse_existing");
});

test("--dup-related alone creates a linked task", () => {
  const existing = runNew("bug", SEED);
  const id = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-related": existing })).result;
  expect(relatedOf(id).map((r) => r.id)).toContain(existing);
});

test("a low-similarity match creates silently: no warning lines, no dup_review event", () => {
  runNew("bug", SEED);
  const weak = { project: SEED.project, title: "Matcher docs typo", description: "Fix spelling in the readme." };
  const { errors } = withCapturedStderr(() => runNew("bug", weak));
  expect(errors).toEqual([]);
  expect(dupReviewEvents()).toEqual([]);
});

test("AIQA-0136: clean intake (no warning) records no dup_review event", () => {
  runNew("bug", { project: "p", title: "Alpha task about widgets", description: "Widget calibration constants." });
  runNew("bug", { project: "p", title: "Unrelated garden planning", description: "Tomato bed irrigation schedule." });
  expect(dupReviewEvents()).toEqual([]);
});

test("AIQA-0136: --dup-check=review without a disposition fails before creation", () => {
  expect(() => runNew("bug", { ...DUP, "dup-check": "review" })).toThrow(/requires an explicit disposition/);
  const db = getDb();
  try {
    expect((db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(0);
  } finally { db.close(); }
});

test("AIQA-0136: --dup-check=review --dup-new creates and records disposition create_new", () => {
  runNew("bug", SEED);
  const { errors } = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-new": true }));
  const events = dupReviewEvents("QA-0002");
  expect(events.length).toBe(1);
  expect(events[0].disposition).toBe("create_new");
  expect(events[0].mode).toBe("review");
  void errors;
});

test("AIQA-0136: --dup-check=review --dup-reuse aborts creation and records reuse_existing", () => {
  const existing = runNew("bug", SEED);
  const { errors } = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-reuse": existing }));

  expect(errors.some((e) => e.includes("Reusing existing ticket"))).toBe(true);
  const db = getDb();
  try {
    expect((db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(1);
  } finally { db.close(); }
  const events = dupReviewEvents(existing);
  expect(events.length).toBe(1);
  expect(events[0].disposition).toBe("reuse_existing");
  expect(events[0].chosen).toBe(existing);
});

test("AIQA-0136: --dup-check=review --dup-related creates the new task WITH a related link and records create_related", () => {
  const existing = runNew("bug", SEED);
  const id = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-related": existing })).result;

  expect(id).not.toBe(existing);
  expect(relatedOf(id).map((r) => r.id)).toContain(existing);
  const events = dupReviewEvents(id);
  expect(events.length).toBe(1);
  expect(events[0].disposition).toBe("create_related");
});

test("AIQA-0136: --no-dup-check intake records a no_dup_check dup_review event", () => {
  runNew("bug", SEED);
  withCapturedStderr(() => runNew("bug", { ...DUP, "no-dup-check": true }));
  const events = dupReviewEvents("QA-0002");
  expect(events.length).toBe(1);
  expect(events[0].mode).toBe("no_dup_check");
  expect(events[0].noDupCheck).toBe(true);
  expect(events[0].disposition).toBe("create_new");
});

test("Muse round-1 fixes: --dup-dismiss records dismiss; review+--no-dup-check errors; --dup-check=review help mentions dismiss", () => {
  runNew("bug", SEED);

  // P2-1: dismiss is now a writable disposition — the warning-fatigue metric has a signal source.
  const id = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-dismiss": true })).result;
  const events = dupReviewEvents(id);
  expect(events.some((e) => e.disposition === "dismiss")).toBe(true);

  // P3-1: the contradictory combination is refused instead of recording a zero-evidence decision.
  expect(() => { withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "no-dup-check": true })); })
    .toThrow(/cannot be combined with --no-dup-check/);

  // P2-1 baseline: review mode --dup-new still records create_new with the --dup-dismiss taxonomy intact.
  const id2 = withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-new": true })).result;
  expect(dupReviewEvents(id2).some((e) => e.disposition === "create_new")).toBe(true);
});

test("review mode accepts exactly ONE disposition and rejects --dup-related/--related-to disagreement (Oracle F7, AIQA-0136)", () => {
  const existing = runNew("bug", SEED);
  const other = runNew("bug", { project: SEED.project, title: "Completely unrelated anchor topic", description: "nothing shared." });

  expect(() => { withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-reuse": existing, "dup-new": true })); })
    .toThrow(/exactly ONE review disposition/);
  expect(() => { withCapturedStderr(() => runNew("bug", { ...DUP, "dup-check": "review", "dup-related": existing, "related-to": other })); })
    .toThrow(/disagree/);
});

const lastDupReview = (): Record<string, unknown> | undefined => dupReviewEvents().at(-1);

test("--related-to against a medium/high match creates a linked task and records create_related", () => {
  const existing = runNew("bug", SEED);
  const id = runNew("bug", { ...DUP, "related-to": existing });
  expect(relatedOf(id).map((r) => r.id)).toContain(existing);
  expect(lastDupReview()).toMatchObject({ disposition: "create_related" });
});

test("--dup-dismiss works without review mode and records mode explicit", () => {
  runNew("bug", SEED);
  const id = runNew("bug", { ...DUP, "dup-dismiss": true });
  expect(id).toBe("QA-0002");
  expect(lastDupReview()).toMatchObject({ disposition: "dismiss", mode: "explicit" });
});

test("--dup-new with no match records nothing; --dup-reuse / --dup-related without a value are errors", () => {
  runNew("bug", { project: "p", title: "Alpha widgets", description: "Widget constants." });
  runNew("bug", { project: "p", title: "Garden irrigation", description: "Tomato beds.", "dup-new": true });
  expect(dupReviewEvents()).toEqual([]);
  expect(() => runNew("bug", { ...DUP, "dup-reuse": true })).toThrow(/--dup-reuse requires a task id value/);
  expect(() => runNew("bug", { ...DUP, "dup-related": true })).toThrow(/--dup-related requires a task id value/);
});

test("a refusal is recorded as disposition refused (mode gate); dup-report counts it apart from warned intakes", () => {
  const existing = runNew("bug", SEED);
  expect(() => runNew("bug", DUP)).toThrow(/Possible duplicate/);
  expect(dupReviewEvents(existing)[0]).toMatchObject({ disposition: "refused", mode: "gate" });
  runNew("bug", { ...DUP, "dup-new": true });

  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => { logs.push(a.join(" ")); };
  try { runDupReport({ json: true, weeks: 4 }); } finally { console.log = orig; }
  const report = JSON.parse(logs[0]) as { refusals: number; warningsPer100Intakes: number; dispositions: Record<string, number> };
  expect(report.refusals).toBe(1);
  expect(report.dispositions.create_new).toBe(1);
  expect(report.warningsPer100Intakes).toBe(50); // 1 warned intake of 2 intakes; the refusal is not an intake
});

function ctxOf(zones: string[], scopes: string[] = ["task:create", "task:update"]): RequestContext {
  return { requestId: "r", principalId: "p", actor: null, principalType: "agent", scopes, zones } as unknown as RequestContext;
}

test("duplicate matching only sees tasks in the caller's zones (no candidate leak, no block)", () => {
  const other = ZONES.find((z) => z !== "local")!;
  runNew("bug", { ...SEED, zone: other });
  const res = postNewTask({ type: "bug", ...DUP }, ctxOf(["local"]));
  expect(res.status).toBe(201);
  // a caller who can see that zone is refused, with the candidate
  const seen = postNewTask({ type: "bug", ...DUP, title: "Search matcher over-matches tokens twice" }, ctxOf(["local", other]));
  expect(seen.status).toBe(409);
});

test("dupReuse / dupRelated need task:update on top of task:create", () => {
  const existing = runNew("bug", SEED);
  const res = postNewTask({ type: "bug", ...DUP, dupReuse: existing }, ctxOf(["local"], ["task:create"]));
  expect(res.status).toBe(403);
  expect(loadTask(existing).body).not.toContain(DUP.title);
  expect(postNewTask({ type: "bug", ...DUP, dupRelated: existing }, ctxOf(["local"], ["task:create"])).status).toBe(403);
});
