import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb } from "../../src/core/db";
import {
  addDependency,
  createRegression,
  createTask,
  deleteProject,
  deleteTask,
  setTaskScope,
  taskExists,
  upsertProjectProfile,
  upsertTaskTemplate,
} from "../../src/core/store";
import { DEFAULT_PRIORITY, taskFilePath, nowIso, type TaskData } from "../../src/core/task";
import { evidenceTaskDir } from "../../src/core/paths";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-delproj-")); process.env.AIQA_HOME = tmpHome; });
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

test("deleteProject removes every task of a project plus its dependent rows, and leaves other projects intact", () => {
  const a = createTask(newFields({ project: "gone" }), "# A\n", { type: "bug" });
  const b = createTask(newFields({ project: "gone" }), "# B\n", { type: "bug" });
  const keep = createTask(newFields({ project: "keep" }), "# Keep\n", { type: "bug" });
  createRegression(a, { mode: "manual", command: "", expected: "", title: "smoke", created_at: nowIso() }, null);
  setTaskScope(b, { files: ["src/x.ts"] });
  addDependency(a, b); // a depends_on b (both in the doomed project)
  fs.mkdirSync(evidenceTaskDir(a), { recursive: true });
  fs.writeFileSync(path.join(evidenceTaskDir(a), "evidence-0001.png"), "x");

  const { deletedTasks } = deleteProject("gone");

  expect(deletedTasks).toBe(2);
  expect(taskExists(a)).toBe(false);
  expect(taskExists(b)).toBe(false);
  expect(taskExists(keep)).toBe(true);
  expect(countRows("regressions")).toBe(0);
  expect(countRows("task_scope")).toBe(0);
  expect(countRows("task_dependencies")).toBe(0);
  expect(fs.existsSync(taskFilePath(a))).toBe(false);
  expect(fs.existsSync(evidenceTaskDir(a))).toBe(false);
  expect(fs.existsSync(taskFilePath(keep))).toBe(true);
});

test("deleteProject removes the project's profile and templates, and logs a project_deleted event", () => {
  createTask(newFields({ project: "gone" }), "# A\n", { type: "bug" });
  upsertProjectProfile("gone", { repo: "/tmp/repo" });
  upsertTaskTemplate("gone", "bug", "high", { criteria: ["c1"] });
  upsertProjectProfile("keep", { repo: "/tmp/other" });

  const { deletedTasks } = deleteProject("gone");

  expect(deletedTasks).toBe(1);
  expect(countRows("project_profiles WHERE project=?", "gone")).toBe(0);
  expect(countRows("task_templates WHERE project=?", "gone")).toBe(0);
  expect(countRows("project_profiles WHERE project=?", "keep")).toBe(1);
  const db = getDb();
  const ev = db.query("SELECT detail FROM events WHERE command='project_deleted'").get() as { detail: string } | null;
  expect(ev).not.toBeNull();
  expect(JSON.parse(ev!.detail)).toEqual({ project: "gone", deletedTasks: 1 });
});

test("deleteProject deletes a config-only project (no tasks) via its profile/templates", () => {
  upsertProjectProfile("configonly", { repo: "/tmp/repo" });
  const { deletedTasks } = deleteProject("configonly");
  expect(deletedTasks).toBe(0);
  expect(countRows("project_profiles WHERE project=?", "configonly")).toBe(0);
});

test("deleteProject throws Project not found for an unknown name with no tasks/profile/templates", () => {
  expect(() => deleteProject("nope")).toThrow("Project not found: nope");
});

test("deleteTask still works after the shared deleteTaskRows refactor", () => {
  const id = createTask(newFields(), "# Doomed\n", { type: "bug" });
  createRegression(id, { mode: "manual", command: "", expected: "", title: "smoke", created_at: nowIso() }, null);
  const deleted = deleteTask(id);
  expect(deleted).toEqual([id]);
  expect(taskExists(id)).toBe(false);
  expect(countRows("regressions")).toBe(0);
});
