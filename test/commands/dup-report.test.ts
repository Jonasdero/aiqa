import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runDupReport } from "../../src/commands/dup-report";
import { getDb } from "../../src/core/db";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-dupreport-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function captureStdout<T>(fn: () => T): { logs: string[]; result: T } {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    return { logs, result: fn() };
  } finally {
    console.log = orig;
  }
}

test("dup-report computes warnings per 100 intakes, disposition rates and --no-dup-check usage from events (AIQA-0138)", () => {
  // 3 intakes with warnings each (4 tasks total in the same vocabulary space), 1 --no-dup-check.
  const seed = { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens." };
  const variants = [
    { project: "web", title: "Search matcher over-matches tokens", description: "The dialog matcher flags tokens." },
    { project: "web", title: "Search matcher over-matches substrings", description: "The dialog matcher flags substrings." },
    { project: "web", title: "Search matcher over-matches inputs", description: "The dialog matcher flags inputs." },
  ];
  runNew("bug", seed);
  for (const v of variants) runNew("bug", { ...v, "dup-new": true });
  // One --no-dup-check intake (also a vocabulary match, so it WOULD have warned).
  runNew("bug", { ...variants[0], title: "Search matcher over-matches fields" , "no-dup-check": true });

  const { logs } = captureStdout(() => runDupReport({ json: true, weeks: 4 }));
  const report = JSON.parse(logs[0]) as {
    intakes: number; warningsPer100Intakes: number;
    dispositions: Record<string, number>; noDupCheck: { count: number; shareOfIntakes: number };
  };

  expect(report.intakes).toBe(5);
  // Intake 1 (the seed) had no prior task to warn against; intakes 2-4 warned, and the 5th
  // (--no-dup-check) never saw the matcher at all → 3 warned of 5 → 60 per 100.
  expect(report.warningsPer100Intakes).toBe(60);
  // create_new = every dup_review event: 3 warned variants + 1 --no-dup-check intake.
  expect(report.dispositions.create_new).toBe(4);
  expect(report.noDupCheck.count).toBe(1);
  expect(report.noDupCheck.shareOfIntakes).toBe(20);
});

test("dup-report is read-only: no tasks or events are written", () => {
  const seed = { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "matcher tokens." };
  runNew("bug", seed);
  const countBefore = (() => { const d = getDb(); try { return (d.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c; } finally { d.close(); } })();
  captureStdout(() => runDupReport({ json: true }));
  const d = getDb();
  try {
    expect((d.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(countBefore);
    expect((d.query("SELECT COUNT(*) AS c FROM events WHERE command NOT IN ('new') AND task_id IS NOT NULL").get() as { c: number }).c).toBe(0);
  } finally { d.close(); }
});

test("dup-report --escape-rate prints candidate re-file pairs against tasks closed in the previous 14 days (newest wins)", () => {
  // A real duplicate is closed, then re-filed with new wording.
  const original = runNew("bug", {
    project: "web",
    title: "Nightly snapshot retention delete fails",
    description: "The retention deleter crashes on expired snapshot leases.",
  });
  runMove(original, "archived");

  const refiled = runNew("bug", {
    project: "web",
    title: "Snapshot retention delete broken",
    description: "Crash when the retention deleter removes expired snapshot leases.",
  });

  const { logs } = captureStdout(() => runDupReport({ escapeRate: true, json: true, weeks: 2 }));
  const parsed = JSON.parse(logs[0]) as { candidates: Array<{ newTaskId: string; closedTaskId: string; score: number }>; note: string };
  expect(parsed.note).toMatch(/not verdicts/);
  const pair = parsed.candidates.find((p) => p.newTaskId === refiled);
  expect(pair).toBeDefined();
  expect(pair!.closedTaskId).toBe(original);

  // Newest wins: a THIRD new task matching the same closed task must not produce a second pair
  // for it.
  const third = runNew("bug", {
    project: "web",
    title: "Snapshot retention delete broken again",
    description: "Crash when the retention deleter removes expired snapshot leases again.",
    "dup-new": true,
  });
  const second = captureStdout(() => runDupReport({ escapeRate: true, json: true, weeks: 2 }));
  const parsed2 = JSON.parse(second.logs[0]) as { candidates: Array<{ newTaskId: string; closedTaskId: string }> };
  const pairsForOriginal = parsed2.candidates.filter((p) => p.closedTaskId === original);
  expect(pairsForOriginal.length).toBe(1);
  // The surviving pair is the NEWEST re-file.
  expect(pairsForOriginal[0].newTaskId).toBe(third);
});

test("dup-report --escape-rate prints nothing when no closed work matches", () => {
  runNew("bug", { project: "web", title: "Unrelated garden planning", description: "Tomato irrigation schedule." });
  const { logs } = captureStdout(() => runDupReport({ escapeRate: true, json: true }));
  const parsed = JSON.parse(logs[0]) as { candidates: unknown[] };
  expect(parsed.candidates).toEqual([]);
});

test("dup-report respects --project", () => {
  runNew("bug", { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "matcher tokens." });
  runNew("bug", { project: "other", title: "Search matcher over-matches tokens", description: "matcher flags." });
  const { logs } = captureStdout(() => runDupReport({ json: true, project: "other" }));
  const report = JSON.parse(logs[0]) as { intakes: number };
  expect(report.intakes).toBe(1);
});

test("dup-review dispositions are visible under --project filtering (Muse P1-2, AIQA-0138)", () => {
  // Regression shape: every dup_review event now carries its project. Before the fix, a
  // --project run dropped ALL dup_review events (projectOf read detail.project, which the
  // event never carried) and reported zero dispositions for every project.
  const seed = { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens." };
  runNew("bug", seed);
  runNew("bug", { project: "zzz", title: "Unrelated telemetry topic", description: "Nothing shared at all." });
  // A warned intake in project web and a clean one in project zzz.
  const warned = runNew("bug", {
    project: "web", title: "Search matcher over-matches tokens again",
    description: "The dialog matcher flags tokens once more.",
    "dup-new": true,
  });
  expect(warned).toBeTruthy();

  const { logs } = captureStdout(() => runDupReport({ json: true, weeks: 4, project: "web" }));
  const report = JSON.parse(logs[0]) as { intakes: number; dispositions: Record<string, number> };
  expect(report.intakes).toBe(2);
  // The warned web intake recorded create_new (plain intake after warning) — visible under
  // --project web only because the event carries project: "web".
  expect(report.dispositions.create_new).toBeGreaterThanOrEqual(1);

  // And the other project's report does not see it.
  const other = captureStdout(() => runDupReport({ json: true, weeks: 4, project: "zzz" }));
  const otherReport = JSON.parse(other.logs[0]) as { dispositions: Record<string, number> };
  expect(otherReport.dispositions.create_new).toBe(0);
});

test("dup-report rejects a non-positive --weeks window (Muse P3-8, AIQA-0138)", () => {
  expect(() => runDupReport({ weeks: 0 })).toThrow(/--weeks must be a positive number/);
  expect(() => runDupReport({ weeks: -3 })).toThrow(/--weeks must be a positive number/);
});

test("warning rate counts only intakes that actually saw the hint; reuse-only decisions never inflate it (Oracle F4, AIQA-0138)", () => {
  // Case A: a review-mode decision in an EMPTY match space records a dup_review event with zero
  // candidates — no warning was shown, so it must not count as one.
  runNew("bug", { project: "web", title: "Lonely izmjvr ticket", description: "unpaired zqxrv words." });
  runNew("bug", { project: "web", title: "Second kdyfjt standalone", description: "disjoint wpmfk vocabulary.", "dup-check": "review", "dup-new": true });

  let report = JSON.parse(captureStdout(() => runDupReport({ json: true, weeks: 4, project: "web" })).logs[0]);
  expect(report.intakes).toBe(2);
  expect(report.warningsPer100Intakes).toBe(0);
  expect(report.dupReviewEvents).toBe(1);

  // Case B: repeated --dup-reuse decisions (dispose against an existing task, nothing created) are
  // real decisions but NOT intakes: the warning rate stays 0, and they surface as reuseDecisions.
  const seed = { project: "web", title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens." };
  const dup = { project: "web", title: "Search matcher over-matches tokens", description: "Same matcher token overlap." };
  const seedId = runNew("bug", seed);
  for (let i = 0; i < 2; i++) {
    withCapturedStderr(() => runNew("bug", { ...dup, "dup-check": "review", "dup-reuse": seedId }));
  }
  report = JSON.parse(captureStdout(() => runDupReport({ json: true, weeks: 4, project: "web" })).logs[0]);
  expect(report.warningsPer100Intakes).toBe(0);       // no NEW intake saw a warning
  expect(report.reuseDecisions).toBe(2);             // but the decisions are visible, separately
});

// Needed helper for this file's stderr-capturing intakes (recordDupReview prints nothing on
// success; a failed reuse aborts creation BEFORE createTask but AFTER stderr notices).
function withCapturedStderr<T>(fn: () => T): T { return fn(); }
