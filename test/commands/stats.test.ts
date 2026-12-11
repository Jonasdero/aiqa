import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, computeStats, computeCycleTimeStats } from "../../src/core/store";
import { runRegressionAdd } from "../../src/commands/regression";
import { runStats } from "../../src/commands/stats";

// Builds a task body with a hand-crafted "## History" section — the same shape move.ts/done.ts/
// fail.ts/pass.ts append to in production — so cycle-time math can be tested against fully
// deterministic timestamps instead of racing real wall-clock time. `historyLines` is given
// OLDEST-FIRST for readability at each call site; this helper reverses it before writing, because
// appendUnderHeading (src/core/frontmatter.ts) always inserts new lines immediately after the
// heading, so every REAL "## History" section is NEWEST-FIRST (entries[0] = most recent). Writing
// the fixture in the same newest-first order production code actually produces is what makes
// these tests exercise the real ordering computeCycleTimeStats has to handle.
function bodyWithHistory(title: string, historyLines: string[]): string {
  const newestFirst = [...historyLines].reverse();
  return `# ${title}\n\n## History\n${newestFirst.map((l) => `- ${l}`).join("\n")}\n`;
}

let tmpHome: string;

function base(overrides: Partial<Record<string, string>> = {}) {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    type: "bug" as const,
    project: "web",
    status: "backlog",
    risk: "med",
    priority: 100,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: at,
    updated_at: at,
    ...overrides,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-stats-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("runStats({json:true}) round-trips computeStats's shape, filtered by project", () => {
  const id1 = createTask(base({ project: "web", status: "backlog" }), "# T1\n", { type: "bug" });
  createTask(base({ project: "web", status: "ready_for_ai", regression_required: "true" }), "# T2\n", { type: "bug" });
  createTask(base({ project: "other", status: "backlog" }), "# T3\n", { type: "bug" });
  createTask(base({ project: "web", status: "ready_for_ai" }), "# T4\n", { type: "bug" });

  runRegressionAdd(id1, { manual: true, title: "smoke test" });

  const logs: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });

  runStats({ project: "web", json: true });
  spy.mockRestore();

  expect(logs.length).toBe(1);
  const parsed = JSON.parse(logs[0]);
  const direct = computeStats({ project: "web" });

  expect(parsed).toEqual(direct);
  expect(parsed.total).toBe(3);
  expect(parsed.byStatus).toContainEqual(["backlog", 1]);
  expect(parsed.byStatus).toContainEqual(["ready_for_ai", 2]);
  expect(parsed.byProject).toEqual([["web", 3]]);
  expect(parsed.regressions).toBe(1);
});

test("runStats({}) prints the human-readable summary lines", () => {
  createTask(base({ project: "web", status: "backlog" }), "# T1\n", { type: "bug" });
  createTask(base({ project: "other", status: "ready_for_ai" }), "# T2\n", { type: "bug" });

  const logs: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });

  runStats({});
  spy.mockRestore();

  const direct = computeStats({});
  expect(logs).toContain(`Total tasks: ${direct.total}`);
  expect(logs).toContain(`Regressions: ${direct.regressions}`);
  expect(logs).toContain("By status:");
  expect(logs).toContain("By project:");
});

test("computeCycleTimeStats replays a done task's History into per-status durations", () => {
  const id = createTask(
    base({ project: "web", status: "done" }),
    bodyWithHistory("T1", [
      "2026-01-01T00:00:00.000Z: created",
      "2026-01-01T02:00:00.000Z: moved to ready_for_ai",
      "2026-01-01T03:00:00.000Z: moved to in_progress",
      "2026-01-01T06:00:00.000Z: moved to ready_for_manual_test",
      "2026-01-01T06:30:00.000Z: manual test passed - looks good",
      "2026-01-01T07:30:00.000Z: done",
    ]),
    { type: "bug" }
  );

  const stats = computeCycleTimeStats({ project: "web" });
  const task = stats.perTask.find((t) => t.id === id);
  expect(task).toBeDefined();
  expect(task!.status).toBe("done");
  expect(task!.totalMs).toBe(7.5 * 60 * 60 * 1000);

  const byStatus = new Map(task!.byStatus);
  expect(byStatus.get("backlog")).toBe(2 * 60 * 60 * 1000);
  expect(byStatus.get("ready_for_ai")).toBe(1 * 60 * 60 * 1000);
  expect(byStatus.get("in_progress")).toBe(3 * 60 * 60 * 1000);
  expect(byStatus.get("ready_for_manual_test")).toBe(0.5 * 60 * 60 * 1000);
  // regression_required is "false" on this task, so "manual test passed" resolves to
  // ready_for_final_review (mirrors pass.ts's own branch), not needs_regression.
  expect(byStatus.get("ready_for_final_review")).toBe(1 * 60 * 60 * 1000);
  // The terminal "done" entry itself never accrues its own duration.
  expect(byStatus.has("done")).toBe(false);

  const projectTotals = new Map(stats.byProjectStatus.find(([p]) => p === "web")?.[1] ?? []);
  expect(projectTotals.get("in_progress")).toBe(3 * 60 * 60 * 1000);
  const overallTotals = new Map(stats.overallByStatus);
  expect(overallTotals.get("in_progress")).toBe(3 * 60 * 60 * 1000);
});

test("computeCycleTimeStats resolves 'manual test passed' to needs_regression when regression_required is true", () => {
  createTask(
    base({ project: "other", status: "needs_regression", regression_required: "true" }),
    bodyWithHistory("T2", [
      "2026-01-01T00:00:00.000Z: created",
      "2026-01-01T01:00:00.000Z: moved to ready_for_manual_test",
      "2026-01-01T02:00:00.000Z: manual test passed - ok",
    ]),
    { type: "bug" }
  );

  const stats = computeCycleTimeStats({ project: "other" });
  const task = stats.perTask[0];
  expect(task.status).toBe("needs_regression");
  const byStatus = new Map(task.byStatus);
  expect(byStatus.get("ready_for_manual_test")).toBe(1 * 60 * 60 * 1000);
  // Task is still open (not done/archived), so the final status accrues an open-ended interval
  // running up to "now" rather than stopping dead at the last History entry.
  expect(byStatus.get("needs_regression")).toBeGreaterThan(0);
  expect(task.totalMs).toBeGreaterThan(2 * 60 * 60 * 1000);
});

test("aiqa stats --cycle-time (json) round-trips computeCycleTimeStats's shape", () => {
  createTask(
    base({ project: "web", status: "done" }),
    bodyWithHistory("T1", [
      "2026-01-01T00:00:00.000Z: created",
      "2026-01-01T01:00:00.000Z: moved to in_progress",
      "2026-01-01T02:00:00.000Z: done",
    ]),
    { type: "bug" }
  );

  const logs: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });
  runStats({ project: "web", json: true, cycleTime: true });
  spy.mockRestore();

  expect(logs.length).toBe(1);
  const parsed = JSON.parse(logs[0]);
  const direct = computeCycleTimeStats({ project: "web" });
  expect(parsed).toEqual(direct);
  expect(parsed.perTask.length).toBe(1);
});

test("aiqa stats --cycle-time prints a human-readable time-in-status report", () => {
  createTask(
    base({ project: "web", status: "done" }),
    bodyWithHistory("T1", [
      "2026-01-01T00:00:00.000Z: created",
      "2026-01-01T01:00:00.000Z: moved to in_progress",
      "2026-01-01T03:00:00.000Z: done",
    ]),
    { type: "bug" }
  );

  const logs: string[] = [];
  const spy = spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logs.push(args.join(" "));
  });
  runStats({ cycleTime: true });
  spy.mockRestore();

  expect(logs).toContain("Cycle time by project/status:");
  expect(logs).toContain("Overall time-in-status:");
  expect(logs).toContain("Per task:");
  expect(logs.some((l) => l.includes("in_progress") && l.includes("2h"))).toBe(true);
});

test("computeCycleTimeStats against realistic newest-first History produces no negative/dropped durations and no status exceeds the task's total elapsed time", () => {
  // Regression test for the QA-0049 bug: computeCycleTimeStats assumed entries[0] was the
  // earliest bullet, but appendUnderHeading always inserts newest-first, so every real History
  // section is newest-first. That mismatch made ready_for_ai/in_progress intervals compute as
  // negative durations, which were silently dropped by the `durationMs <= 0` filter, misattributing
  // all elapsed time to "backlog" via the final ("created") entry -- producing a backlog duration
  // that exceeded the task's own totalMs. bodyWithHistory now writes newest-first (matching
  // production), so this test exercises the real on-disk ordering directly.
  const id = createTask(
    base({ project: "web", status: "in_progress" }),
    bodyWithHistory("T3", [
      "2026-07-14T13:57:18.257Z: created",
      "2026-07-14T13:57:25.509Z: moved to ready_for_ai",
      "2026-07-14T13:57:26.558Z: moved to in_progress",
    ]),
    { type: "bug" }
  );

  const stats = computeCycleTimeStats({ project: "web" });
  const task = stats.perTask.find((t) => t.id === id);
  expect(task).toBeDefined();

  const byStatus = new Map(task!.byStatus);
  // No interval should have been dropped as non-positive: both the backlog->ready_for_ai and
  // ready_for_ai->in_progress transitions must have recorded a positive duration.
  expect(byStatus.get("backlog")).toBeGreaterThan(0);
  expect(byStatus.get("ready_for_ai")).toBeGreaterThan(0);

  // Every closed status interval must be within the task's total elapsed time -- the bug produced
  // a "backlog" duration (35.7s) that exceeded the task's own totalMs (27.4s).
  const sumOfClosedIntervals = (byStatus.get("backlog") ?? 0) + (byStatus.get("ready_for_ai") ?? 0);
  expect(sumOfClosedIntervals).toBeLessThanOrEqual(task!.totalMs);
  for (const [, durationMs] of task!.byStatus) {
    expect(durationMs).toBeLessThanOrEqual(task!.totalMs);
  }
});

test("existing byStatus/byProject point-in-time stats are unaffected by --cycle-time additions", () => {
  createTask(base({ project: "web", status: "backlog" }), "# T1\n", { type: "bug" });
  const stats = computeStats({ project: "web" });
  expect(stats).toEqual({
    total: 1,
    byStatus: [["backlog", 1]],
    byProject: [["web", 1]],
    regressions: 0,
    byProjectStatus: [["web", [["backlog", 1]]]],
    attention: [],
    // AIQA-0137 health counters, same scope: the one backlog task is open and (fixture date
    // 2026-01-01, far in the past) counts as stale; nothing is closed.
    openCount: 1,
    staleOpenCount: 1,
    closedLast14Days: 0,
    staleOpenThresholdDays: 21,
  });
});

test("computeStats cross-tabs open work per project/status and ranks attention", () => {
  // web: 1 failed + 1 blocked + 1 in_progress = 2 attention; api: 1 ready_for_manual_test = 1
  // attention; docs: only backlog = 0 attention (excluded from `attention`).
  createTask(base({ project: "web", status: "manual_test_failed" }), "# W1\n", { type: "bug" });
  createTask(base({ project: "web", status: "blocked" }), "# W2\n", { type: "bug" });
  createTask(base({ project: "web", status: "in_progress" }), "# W3\n", { type: "bug" });
  createTask(base({ project: "api", status: "ready_for_manual_test" }), "# A1\n", { type: "bug" });
  createTask(base({ project: "docs", status: "backlog" }), "# D1\n", { type: "bug" });

  const stats = computeStats({});

  // byProjectStatus: projects ordered by total desc then name (web=3, api=1, docs=1 -> api before
  // docs by name); statuses within a project in canonical STATUSES order; only count>0 cells.
  expect(stats.byProjectStatus).toEqual([
    ["web", [["in_progress", 1], ["manual_test_failed", 1], ["blocked", 1]]],
    ["api", [["ready_for_manual_test", 1]]],
    ["docs", [["backlog", 1]]],
  ]);

  // attention: web (2) ranks before api (1); docs excluded (0 attention).
  expect(stats.attention).toEqual([["web", 2], ["api", 1]]);
});

// G6 regression (Phase 10, commit 3): statusAfterHistoryEntry (src/core/store.ts) matched
// /^moved to (\S+)$/ -- a `moved to X (forced)` line (written by a --force move, see
// src/commands/move.ts) does NOT match that pattern, so it returned null and the whole interval
// silently dropped out of the cycle-time replay. This proves the widened regex
// (/^moved to (\S+)(?: \(forced\))?$/) recovers that interval instead of dropping it.
test("a forced move is not silently dropped from the cycle-time replay", () => {
  const id = createTask(
    base({ project: "web", status: "done" }),
    bodyWithHistory("T-forced", [
      "2026-01-01T00:00:00.000Z: created",
      "2026-01-01T01:00:00.000Z: moved to needs_regression (forced)",
      "2026-01-01T03:00:00.000Z: done",
    ]),
    { type: "bug" }
  );

  const stats = computeCycleTimeStats({ project: "web" });
  const task = stats.perTask.find((t) => t.id === id);
  expect(task).toBeDefined();
  const byStatus = new Map(task!.byStatus);
  // 1 hour in backlog (created -> forced move), then 2 hours in needs_regression (forced move ->
  // done). Before the regex fix, the forced-move entry parses to null and this second interval is
  // dropped entirely -- byStatus.get("needs_regression") comes back undefined instead of 2h.
  expect(byStatus.get("backlog")).toBe(1 * 60 * 60 * 1000);
  expect(byStatus.get("needs_regression")).toBe(2 * 60 * 60 * 1000);
});
