import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runDependsAdd, runDependsRemove } from "../../src/commands/depends";
import { runMove } from "../../src/commands/move";
import { runDone } from "../../src/commands/done";
import { nextForRole, blockedCandidatesForRole } from "../../src/commands/next";
import { showTaskJson } from "../../src/commands/show";
import { boardColumns } from "../../src/commands/board";
import { dependenciesOf, dependentsOf } from "../../src/core/store";

let tmpHome: string;

function newTask(title: string) {
  return runNew("feature", { project: "photon", title, description: `${title} description.` });
}

// role: "epic" skips the content checks (acceptance criteria / test-plan pass) doneProblems
// otherwise requires, so these fixtures can reach 'done' without building out a whole task body —
// letting the tests focus purely on dependency/blocked-state behavior.
function newEpic(title: string) {
  return runNew("feature", { project: "photon", title, description: `${title} description.`, role: "epic" });
}

// Drives a task all the way to 'done' via the same status sequence every other command in this
// repo requires (ready_for_ai -> in_progress -> ready_for_manual_test -> ready_for_final_review),
// then runDone (an epic has no content gate left to satisfy at that point).
function finish(id: string) {
  runMove(id, "ready_for_ai");
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");
  runMove(id, "ready_for_final_review");
  runDone(id);
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-depends-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("runDependsAdd records taskId depends on dependsOnId", () => {
  const a = newTask("A");
  const b = newTask("B");

  runDependsAdd(a, b);

  expect(dependenciesOf(a).map((d) => d.id)).toEqual([b]);
  expect(dependentsOf(b).map((d) => d.id)).toEqual([a]);
});

test("runDependsAdd rejects a task depending on itself", () => {
  const a = newTask("A");
  expect(() => runDependsAdd(a, a)).toThrow(/cannot depend on itself/);
});

test("runDependsAdd rejects an unknown task id on either side", () => {
  const a = newTask("A");
  expect(() => runDependsAdd("QA-9999", a)).toThrow(/Task not found: QA-9999/);
  expect(() => runDependsAdd(a, "QA-9999")).toThrow(/Task not found: QA-9999/);
});

test("runDependsAdd rejects a direct cycle (A depends on B, B depends on A)", () => {
  const a = newTask("A");
  const b = newTask("B");
  runDependsAdd(a, b);

  expect(() => runDependsAdd(b, a)).toThrow(/cycle/);
});

test("runDependsAdd rejects a transitive cycle (A->B->C, then C->A)", () => {
  const a = newTask("A");
  const b = newTask("B");
  const c = newTask("C");
  runDependsAdd(a, b);
  runDependsAdd(b, c);

  expect(() => runDependsAdd(c, a)).toThrow(/cycle/);
});

test("runDependsAdd is idempotent for the same edge added twice", () => {
  const a = newTask("A");
  const b = newTask("B");
  runDependsAdd(a, b);
  runDependsAdd(a, b);

  expect(dependenciesOf(a).map((d) => d.id)).toEqual([b]);
});

test("runDependsRemove clears a dependency edge", () => {
  const a = newTask("A");
  const b = newTask("B");
  runDependsAdd(a, b);

  runDependsRemove(a, b);

  expect(dependenciesOf(a)).toEqual([]);
  expect(dependentsOf(b)).toEqual([]);
});

test("runDependsRemove on a non-existent edge is a harmless no-op", () => {
  const a = newTask("A");
  const b = newTask("B");
  expect(() => runDependsRemove(a, b)).not.toThrow();
});

test("show reflects blocked state while the dependency is unfinished, and clears once it is done", () => {
  const a = newTask("A");
  const b = newEpic("B");
  runDependsAdd(a, b);

  const blockedResult = showTaskJson(a);
  expect(blockedResult.blocked).toBe(true);
  expect(blockedResult.dependsOn).toEqual([{ id: b, title: "B", status: "backlog" }]);
  expect(showTaskJson(b).blocks).toEqual([{ id: a, title: "A", status: "backlog" }]);

  finish(b);

  const unblockedResult = showTaskJson(a);
  expect(unblockedResult.blocked).toBe(false);
  expect(unblockedResult.dependsOn).toEqual([{ id: b, title: "B", status: "done" }]);
});

test("next --role never hands out a task blocked by an unfinished dependency", () => {
  const blocker = newEpic("Blocker");
  const blocked = newTask("Blocked");
  runDependsAdd(blocked, blocker);
  runMove(blocked, "ready_for_ai");

  expect(nextForRole("implementer")).toBeNull();

  const report = blockedCandidatesForRole("implementer");
  expect(report).toHaveLength(1);
  expect(report[0].id).toBe(blocked);
  expect(report[0].blockedBy[0].id).toBe(blocker);
  expect(report[0].blockedBy[0].status).toBe("backlog");
});

test("next --role unblocks once the dependency reaches done", () => {
  const blocker = newEpic("Blocker");
  const blocked = newTask("Blocked");
  runDependsAdd(blocked, blocker);
  runMove(blocked, "ready_for_ai");

  expect(nextForRole("implementer")).toBeNull();

  finish(blocker);

  expect(nextForRole("implementer")?.id).toBe(blocked);
  expect(blockedCandidatesForRole("implementer")).toEqual([]);
});

test("board marks a blocked task and clears the marker once unblocked", () => {
  const blocker = newEpic("Blocker");
  const blocked = newTask("Blocked");
  runDependsAdd(blocked, blocker);

  const columns = boardColumns();
  const backlog = columns.find((c) => c.status === "backlog")!;
  expect(backlog.tasks.find((t) => t.id === blocked)?.blocked).toBe(true);
  expect(backlog.tasks.find((t) => t.id === blocker)?.blocked).toBe(false);

  finish(blocker);

  const afterColumns = boardColumns();
  const backlogAfter = afterColumns.find((c) => c.status === "backlog")!;
  expect(backlogAfter.tasks.find((t) => t.id === blocked)?.blocked).toBe(false);
});
