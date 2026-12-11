import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb } from "../../src/core/db";
import {
  addDependency,
  createRegression,
  createTask,
  deleteTask,
  setParent,
  setTaskScope,
  taskExists,
} from "../../src/core/store";
import { DEFAULT_PRIORITY, taskFilePath, nowIso, type TaskData } from "../../src/core/task";
import { evidenceTaskDir } from "../../src/core/paths";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-del-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

function newFields(over: Partial<TaskData> = {}): Omit<TaskData, "id"> {
  const now = nowIso();
  return {
    type: "bug", project: "p", status: "backlog", risk: "medium", priority: DEFAULT_PRIORITY,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: now, updated_at: now, ...over,
  };
}

function countRows(sql: string, ...params: string[]): number {
  const db = getDb();
  const { c } = db.query(`SELECT COUNT(*) AS c FROM ${sql}`).get(...params) as { c: number };
  return c;
}

test("deleteTask removes the task row, its regression/scope rows, its projection file, and returns the id", () => {
  const id = createTask(newFields(), "# Doomed\n\n## Context\nbye\n", { type: "bug" });
  createRegression(id, { mode: "manual", command: "", expected: "", title: "smoke", created_at: nowIso() }, null);
  setTaskScope(id, { files: ["src/a.ts"] });
  fs.mkdirSync(evidenceTaskDir(id), { recursive: true });
  fs.writeFileSync(path.join(evidenceTaskDir(id), "evidence-0001.png"), "x");
  expect(fs.existsSync(taskFilePath(id))).toBe(true);

  const deleted = deleteTask(id);

  expect(deleted).toEqual([id]);
  expect(taskExists(id)).toBe(false);
  expect(countRows("regressions WHERE task_id=?", id)).toBe(0);
  expect(countRows("task_scope WHERE task_id=?", id)).toBe(0);
  expect(fs.existsSync(taskFilePath(id))).toBe(false);
  expect(fs.existsSync(evidenceTaskDir(id))).toBe(false);
});

test("deleteTask preserves the events audit trail and logs a task_deleted event", () => {
  const id = createTask(newFields(), "# T\n", { type: "bug" });
  deleteTask(id);
  const db = getDb();
  const rows = db.query("SELECT command FROM events WHERE task_id=? ORDER BY id").all(id) as { command: string }[];
  expect(rows.map((r) => r.command)).toEqual(["new", "task_deleted"]);
});

test("deleteTask on a parent WITHOUT cascade throws and leaves everything intact", () => {
  const parent = createTask({ ...newFields(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const child = createTask(newFields(), "# Child\n", { type: "bug" });
  setParent(child, parent);

  expect(() => deleteTask(parent)).toThrow(`Cannot delete ${parent}: it has 1 child task(s). Pass --cascade to delete them too.`);
  expect(taskExists(parent)).toBe(true);
  expect(taskExists(child)).toBe(true);
});

test("deleteTask WITH cascade deletes parent + all children and returns every id", () => {
  const parent = createTask({ ...newFields(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const childA = createTask(newFields(), "# Child A\n", { type: "bug" });
  const childB = createTask(newFields(), "# Child B\n", { type: "bug" });
  setParent(childA, parent);
  setParent(childB, parent);

  const deleted = deleteTask(parent, { cascade: true });

  expect(deleted.sort()).toEqual([parent, childA, childB].sort());
  expect(taskExists(parent)).toBe(false);
  expect(taskExists(childA)).toBe(false);
  expect(taskExists(childB)).toBe(false);
  expect(fs.existsSync(taskFilePath(childA))).toBe(false);
  expect(fs.existsSync(taskFilePath(childB))).toBe(false);
});

test("deleteTask removes a dependency edge pointing AT the deleted task (depends_on_id), leaving no dangling edge", () => {
  const target = createTask(newFields(), "# Target\n", { type: "bug" });
  const dependent = createTask(newFields(), "# Dependent\n", { type: "bug" });
  addDependency(dependent, target); // dependent depends_on target
  expect(countRows("task_dependencies")).toBe(1);

  deleteTask(target);

  expect(taskExists(target)).toBe(false);
  expect(taskExists(dependent)).toBe(true);
  expect(countRows("task_dependencies")).toBe(0);
});

test("deleteTask throws Task not found for a missing id", () => {
  expect(() => deleteTask("QA-9999")).toThrow("Task not found: QA-9999");
});
