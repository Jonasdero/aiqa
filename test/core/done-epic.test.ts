import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runMove } from "../../src/commands/move";
import { runDone } from "../../src/commands/done";
import {
  createTask,
  loadTask,
  setParent,
  importFromMarkdown,
} from "../../src/core/store";
import { nowIso, taskFilePath, type TaskData } from "../../src/core/task";

let tmpHome: string;

function base(overrides: Partial<Omit<TaskData, "id">> = {}): Omit<TaskData, "id"> {
  const at = nowIso();
  return {
    type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
    ...overrides,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-done-epic-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("an epic with all children done can be marked done, skipping the ordinary content checks", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "done" }), "# Child\n", { type: "bug" });
  // The epic itself has no acceptance criteria / test result content, and role='epic' skips those
  // checks entirely — only the child-done and (unset) regression_required checks apply.
  runMove(epic, "ready_for_final_review");
  expect(() => runDone(epic)).not.toThrow();
  expect(loadTask(epic).data.status).toBe("done");
});

test("an epic with one open child cannot be marked done", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "done" }), "# Done child\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "in_progress" }), "# Open child\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  expect(() => runDone(epic)).toThrow(/child task\(s\) are not yet done/);
  expect(loadTask(epic).data.status).toBe("ready_for_final_review");
});

test("an epic with regression_required=true and no regression case cannot be marked done", () => {
  const epic = createTask(base({ role: "epic", regression_required: "true" }), "# Epic\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "done" }), "# Child\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  expect(() => runDone(epic)).toThrow(/regression required but none recorded/);
});

test("an epic with no children is allowed to be marked done", () => {
  const epic = createTask(base({ role: "epic" }), "# Empty epic\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  expect(() => runDone(epic)).not.toThrow();
});

test("importFromMarkdown enforces the same epic-aware done rules as runDone", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "in_progress" }), "# Open child\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  // Same failure runDone would produce, but reached via a hand-edited projection + import instead.
  const forced = fs.readFileSync(taskFilePath(epic), "utf-8")
    .replace("status: ready_for_final_review", "status: done");
  fs.writeFileSync(taskFilePath(epic), forced);
  expect(() => importFromMarkdown(epic)).toThrow(/child task\(s\) are not yet done/);
  expect(loadTask(epic).data.status).toBe("ready_for_final_review");
});

test("importFromMarkdown allows an epic to reach done when its children are all done", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  createTask(base({ parent_id: epic, status: "done" }), "# Child\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  const forced = fs.readFileSync(taskFilePath(epic), "utf-8")
    .replace("status: ready_for_final_review", "status: done");
  fs.writeFileSync(taskFilePath(epic), forced);
  const res = importFromMarkdown(epic);
  expect(res.updated).toBe(1);
  expect(loadTask(epic).data.status).toBe("done");
});

test("attempting to add a child under a done epic via setParent is rejected", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  runDone(epic);
  const child = createTask(base(), "# Child\n", { type: "bug" });
  expect(() => setParent(child, epic)).toThrow(/already done/);
  expect(loadTask(child).data.parent_id).toBeNull();
});

test("attempting to create a new child under a done epic via createTask is rejected", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  runMove(epic, "ready_for_final_review");
  runDone(epic);
  expect(() => createTask(base({ parent_id: epic }), "# Child\n", { type: "bug" })).toThrow(/already done/);
});
