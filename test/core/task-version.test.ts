import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { createTask, loadTask, updateTask, reorderTasks, setParent, createRegression, claimTask, VersionConflictError } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { nowIso } from "../../src/core/task";
import type { RequestContext } from "../../src/core/context";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-ver-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

const CTX: RequestContext = {
  requestId: "req-1", principalId: null, actor: "tester", principalType: "human",
  scopes: [], zones: [],
};

test("a newly created task starts at version 1", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(loadTask(id).data.version).toBe(1);
});

test("each updateTask call increments version by exactly 1", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const first = loadTask(id);
  updateTask(id, { ...first.data, status: "ready_for_ai" }, first.body, "test", {});
  expect(loadTask(id).data.version).toBe(2);
  const second = loadTask(id);
  updateTask(id, { ...second.data, status: "in_progress" }, second.body, "test", {});
  expect(loadTask(id).data.version).toBe(3);
});

test("two stale readers racing: first updateTask wins (v1->v2), second's stale v1 write throws VersionConflictError with correct fields, and only the first writer's content survives", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const readerA = loadTask(id); // version 1
  const readerB = loadTask(id); // version 1 (stale relative to readerA's write below)

  updateTask(id, { ...readerA.data, status: "ready_for_ai" }, "writer A body\n", "test", {});
  expect(loadTask(id).data.version).toBe(2);

  let thrown: unknown;
  try {
    updateTask(id, { ...readerB.data, status: "in_progress" }, "writer B body\n", "test", {});
  } catch (e) {
    thrown = e;
  }
  expect(thrown).toBeInstanceOf(VersionConflictError);
  const err = thrown as InstanceType<typeof VersionConflictError>;
  expect(err.code).toBe("version_conflict");
  expect(err.taskId).toBe(id);
  expect(err.expectedVersion).toBe(1);
  expect(err.actualVersion).toBe(2);

  const final = loadTask(id);
  expect(final.body).toBe("writer A body\n");
  expect(final.body).not.toContain("writer B body");
  expect(final.data.status).toBe("ready_for_ai");
  expect(final.data.version).toBe(2); // not 3 -- writer B's attempt never applied
});

test("updateTask on a missing task throws a plain Error 'Task not found: <id>', not a VersionConflictError", () => {
  const missingId = "QA-9999";
  let thrown: unknown;
  try {
    updateTask(missingId, { ...base(), id: missingId, version: 1 }, "# gone\n", "test", {});
  } catch (e) {
    thrown = e;
  }
  expect(thrown).not.toBeInstanceOf(VersionConflictError);
  expect(thrown).toBeInstanceOf(Error);
  expect((thrown as Error).message).toBe(`Task not found: ${missingId}`);
});

test("a version-less (synthetic) TaskData updates unconditionally with no conflict (documented fail-open)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  // Bump the real version to 2 first, then update using a hand-built TaskData with no `version`
  // field at all (mirrors the many synthetic object literals in this codebase's other tests).
  const loaded = loadTask(id);
  updateTask(id, { ...loaded.data, status: "ready_for_ai" }, loaded.body, "test", {});
  expect(loadTask(id).data.version).toBe(2);

  const synthetic = { ...base(), status: "in_progress" }; // no `version` key
  expect(() => updateTask(id, synthetic as never, "synthetic write\n", "test", {})).not.toThrow();
  const after = loadTask(id);
  expect(after.data.status).toBe("in_progress");
  expect(after.data.version).toBe(3); // still bumped, just never CAS-checked
});

test("claimTask does NOT bump the task's version (regression guard)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(loadTask(id).data.version).toBe(1);
  const claimed = claimTask(id, "session-1", nowIso(), nowIso(), CTX);
  expect(claimed).toBe(true);
  expect(loadTask(id).data.version).toBe(1);
});

test("reorderTasks bumps version on every reordered task", () => {
  const a = createTask(base(), "# A\n", { type: "bug" });
  const b = createTask(base(), "# B\n", { type: "bug" });
  const taskA = loadTask(a).data;
  const taskB = loadTask(b).data;
  reorderTasks([{ ...taskB, priority: 10 }, { ...taskA, priority: 20 }]);
  expect(loadTask(a).data.version).toBe(2);
  expect(loadTask(b).data.version).toBe(2);
});

test("setParent bumps the child task's version", () => {
  const parent = createTask({ ...base(), role: "epic" }, "# P\n", { type: "bug" });
  const child = createTask(base(), "# C\n", { type: "bug" });
  expect(loadTask(child).data.version).toBe(1);
  setParent(child, parent);
  expect(loadTask(child).data.version).toBe(2);
});

test("createRegression's status-promote path bumps the task's version", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(loadTask(id).data.version).toBe(1);
  createRegression(id, { mode: "manual", command: "", expected: "", title: "flaky thing", created_at: nowIso() }, "needs_regression");
  expect(loadTask(id).data.version).toBe(2);
  expect(loadTask(id).data.status).toBe("needs_regression");
});

// FIX F2: the pre-check read (SELECT status, version) can pass while the row is concurrently
// deleted before the CAS UPDATE runs. True cross-process interleaving between those two specific
// statements isn't reproducible from a single synchronous test process (see
// mutation.concurrency.test.ts's subprocess pattern for genuine cross-process races); this
// directly unit-tests updateTask's disambiguation logic instead, by intercepting the shared
// connection's query() to delete the row as a side effect exactly when the real UPDATE statement
// runs -- reproducing "row existed at pre-check, gone by the UPDATE" deterministically.
test("a task deleted between the pre-check read and the CAS UPDATE surfaces as 'Task not found', not a crash or a VersionConflictError with a null actualVersion", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { data, body } = loadTask(id);
  const db = getDb();
  const originalQuery = db.query.bind(db);
  let injected = false;
  (db as unknown as { query: typeof db.query }).query = ((sql: string) => {
    const stmt = originalQuery(sql);
    if (!injected && /UPDATE tasks SET type=\$type/.test(sql)) {
      const originalRun = stmt.run.bind(stmt);
      (stmt as unknown as { run: typeof stmt.run }).run = ((params: unknown) => {
        injected = true;
        originalQuery("DELETE FROM tasks WHERE id=?").run(id);
        return originalRun(params as never);
      }) as typeof stmt.run;
    }
    return stmt;
  }) as typeof db.query;

  try {
    let thrown: unknown;
    try {
      updateTask(id, data, body, "test", {});
    } catch (e) {
      thrown = e;
    }
    expect(thrown).not.toBeInstanceOf(VersionConflictError);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe(`Task not found: ${id}`);
  } finally {
    (db as unknown as { query: typeof db.query }).query = originalQuery;
  }
});
