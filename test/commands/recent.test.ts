import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runComment } from "../../src/commands/comment";
import { runRecent, parseSince } from "../../src/commands/recent";
import { nextForRole, nextWithReason } from "../../src/commands/next";
import { addDependency, createTask, computeStats, loadTask } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import type { TaskData } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-recent-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- --since parsing ---------------------------------------------------------------------------

test("parseSince accepts hours and days and rejects anything else", () => {
  expect(parseSince("14d")).toBe(14 * 24 * 60 * 60 * 1000);
  expect(parseSince("12h")).toBe(12 * 60 * 60 * 1000);
  expect(() => parseSince("14")).toThrow(/--since/);
  expect(() => parseSince("fortnight")).toThrow(/--since/);
});

// --- aiqa recent --closed -----------------------------------------------------------------------

// Helper: the event row datetime of a task's latest recorded closure (done or move -> done/archived)
// — exactly the derivation the production code uses, so the test asserts against the same source.
function latestClosureEventAt(id: string): string {
  const d = getDb();
  try {
    const row = d
      .query("SELECT at, command, detail FROM events WHERE task_id=? AND command IN ('move','done') ORDER BY id DESC")
      .all(id) as { at: string; command: string; detail: string }[];
    for (const r of row) {
      if (r.command === "done") return r.at;
      const detail = JSON.parse(r.detail) as { to?: string };
      if (detail.to === "done" || detail.to === "archived") return r.at;
    }
    throw new Error(`no closure event for ${id}`);
  } finally { d.close(); }
}

test("recent --closed derives closedAt from the recorded transition events, NOT from updated_at", () => {
  const a = runNew("bug", { project: "web", title: "Closed by aiqa done", description: "first." });
  runMove(a, "archived");
  const b = runNew("bug", { project: "web", title: "Closed by move to archived", description: "second." });
  runMove(b, "archived");

  const closed = runRecentJson({ since: "14d", project: "web" });
  const aRow = closed.find((t) => t.id === a)!;
  const bRow = closed.find((t) => t.id === b)!;
  expect(aRow).toBeDefined();
  expect(aRow.status).toBe("archived");
  expect(aRow.closedAt).toBe(latestClosureEventAt(a));
  // NOT updated_at: touch the task AFTER closure (a comment) — updated_at moves, closedAt stays.
  const closureAt = aRow.closedAt;
  runComment(a, "post-closure note bumping updated_at");
  const closedAgain = runRecentJson({ since: "14d", project: "web" });
  expect(closedAgain.find((t) => t.id === a)!.closedAt).toBe(closureAt);
  expect(loadTask(a).data.updated_at >= closureAt).toBe(true);
  expect(bRow).toBeDefined();
  expect(bRow.closedAt).toBe(latestClosureEventAt(b));
});

test("recent --closed sorts newest first and honors --project", () => {
  const a = runNew("bug", { project: "web", title: "Archived one", description: "a." });
  runMove(a, "archived");
  const b = runNew("bug", { project: "web", title: "Archived two", description: "b." });
  runMove(b, "archived");

  const closed = runRecentJson({ since: "1h", project: "web" });
  const ids = closed.map((t) => t.id);
  expect(ids).toEqual(expect.arrayContaining([a, b]));
  // ids[0] closed no earlier than ids[1] (string-dated event rows, so direct comparison works)
  expect(latestClosureEventAt(ids[0]) >= latestClosureEventAt(ids[1])).toBe(true);

  const other = runRecentJson({ since: "1h", project: "untouched-project" });
  expect(other).toEqual([]);
});

test("recent --closed --since filters by closure time", () => {
  const a = runNew("bug", { project: "web", title: "Just archived", description: "a." });
  runMove(a, "archived");
  // Closed 30 days ago, synthesized the same way the store records it: a 'move' event whose
  // detail.to is terminal. (Events are only ever appended, so backdating the ROW is safe here.)
  const old = runNew("bug", { project: "web", title: "Archived long ago", description: "o." });
  runMove(old, "archived");
  const d = getDb();
  try {
    const monthAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    d.query("UPDATE events SET at=? WHERE task_id=? AND detail LIKE '%archived%'").run(monthAgo, old);
  } finally { d.close(); }

  const recent14 = runRecentJson({ since: "14d", project: "web" });
  expect(recent14.map((t) => t.id)).toEqual([a]);
  const recent60 = runRecentJson({ since: "60d", project: "web" });
  expect(recent60.map((t) => t.id)).toEqual(expect.arrayContaining([a, old]));
});

test("recent requires --closed and --since", () => {
  expect(() => runRecent({})).toThrow(/only --closed is supported/);
  expect(() => runRecent({ closed: true })).toThrow(/--since is required/);
});

// --- next --explain ------------------------------------------------------------------------------

function explanationEnvelope(role: string, project?: string, resolvedTask: TaskData | null = null) {
  return nextWithReason(role, { project, resolvedTask }) as { task: TaskData | null; reason: string | null; blockedBy: Array<{ id: string; blockedBy: Array<{ id: string }> }> };
}

test("next --explain (AIQA-0137) reports reason + blockedBy when nothing is selectable", () => {
  // No tasks at all -> "no eligible task"
  const empty = explanationEnvelope("implementer", "web");
  expect(empty.task).toBeNull();
  expect(empty.reason).toMatch(/no eligible task/);
  expect(empty.blockedBy).toEqual([]);

  // Eligible task blocked by an unfinished dependency -> reason mentions blocking + blocker listed
  const blocker = runNew("bug", { project: "web", title: "Dependency blocker", description: "b." });
  const dependent = runNew("bug", { project: "web", title: "Dependent implementation task", description: "d." });
  addDependency(dependent, blocker);
  runMove(dependent, "ready_for_ai");

  const blocked = explanationEnvelope("implementer", "web");
  expect(blocked.task).toBeNull();
  expect(blocked.reason).toMatch(/blocked/);
  const blockedDependent = blocked.blockedBy.find((c) => c.id === dependent);
  expect(blockedDependent).toBeDefined();
  expect(blockedDependent!.blockedBy[0].id).toBe(blocker);
});

test("next --explain with a resolved task wraps it with null reason and empty blockedBy", () => {
  const id = runNew("bug", { project: "web", title: "Claimable implementer task", description: "c." });
  runMove(id, "ready_for_ai");
  const task = nextForRole("implementer", { project: "web" });
  expect(task?.id).toBe(id);
  expect(explanationEnvelope("implementer", "web", task)).toEqual({ task, reason: null, blockedBy: [] });
});

// --- stats counters ------------------------------------------------------------------------------

test("computeStats gains openCount / staleOpenCount / closedLast14Days without changing existing values (AIQA-0137)", () => {
  // Created 40 days ago -> stale (threshold 21d); one fresh task; archive one fresh task now.
  const old = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
  const now = new Date().toISOString();
  const base = {
    type: "bug" as const, project: "web", status: "backlog", risk: "medium" as const, priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: old, updated_at: old, parent_id: null, role: "task" as const,
  };
  createTask(base, "# Stale\n", { type: "bug" }); // stale + open
  const fresh = createTask({ ...base, created_at: now, updated_at: now }, "# Fresh\n", { type: "bug" }); // fresh + open
  const toClose = createTask({ ...base, created_at: now, updated_at: now }, "# C1\n", { type: "bug" });
  runMove(toClose, "archived"); // closed NOW -> closedLast14Days

  const s = computeStats({ project: "web" });
  expect(s.openCount).toBe(2);
  expect(s.staleOpenCount).toBe(1);
  expect(s.closedLast14Days).toBe(1);
  expect(s.staleOpenThresholdDays).toBe(21);

  // Existing values for the same scope are untouched: total 3, one archived, two backlog.
  expect(s.total).toBe(3);
  expect(s.byStatus).toEqual(expect.arrayContaining([["archived", 1], ["backlog", 2]]));
  void fresh;
});

// --- helpers -------------------------------------------------------------------------------------

type RecentRow = { id: string; title: string; status: string; closedAt: string };

function runRecentJson(opts: { since: string; project?: string }): RecentRow[] {
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runRecent({ closed: true, ...opts, json: true });
  } finally {
    console.log = orig;
  }
  return (JSON.parse(logs[0]) as { tasks: RecentRow[] }).tasks;
}

test("an identity move to the same terminal status is not a new closure (Oracle F10, AIQA-0137)", () => {
  const a = runNew("bug", { project: "web", title: "Identity move closure repro", description: "x" });
  runMove(a, "archived");
  const before = JSON.parse(JSON.stringify(runRecentJson({ since: "14d", project: "web" }))).find((t: { id: string }) => t.id === a);
  const closedAtFirst = before.closedAt;
  // Ensure the second event lands at a LATER timestamp than the first closure.
  const until = Date.now() + 5;
  while (Date.now() < until) { /* busy-wait 5ms for a distinct timestamp */ }
  runMove(a, "archived"); // identity transition: legal, writes a move event, moves nothing
  const after = JSON.parse(JSON.stringify(runRecentJson({ since: "14d", project: "web" }))).find((t: { id: string }) => t.id === a);
  expect(after.closedAt).toBe(closedAtFirst);
});
