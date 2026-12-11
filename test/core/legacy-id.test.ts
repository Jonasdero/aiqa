import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, loadTask, updateTask, requireTaskId } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { nowIso, type TaskData } from "../../src/core/task";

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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-legacy-id-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// Stamps a legacy_id directly on the row, simulating what the alias-backfill script does --
// bypasses the store's write API on purpose, since nothing in the normal write path ever sets
// legacy_id itself (it's populated only by the one-off backfill).
function stampLegacyId(taskId: string, legacyId: string): void {
  const db = getDb();
  try {
    db.query("UPDATE tasks SET legacy_id=$legacy WHERE id=$id").run({ $legacy: legacyId, $id: taskId });
  } finally {
    db.close();
  }
}

test("loadTask resolves an old QA-#### id through its legacy_id alias", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");
  const { data } = loadTask("QA-0042");
  expect(data.id).toBe(newId);
});

test("updateTask resolves an old id and mutates the canonical row", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");
  const { data, body } = loadTask("QA-0042");
  updateTask("QA-0042", { ...data, priority: 5 }, body, "priority", { priority: 5 });
  expect(loadTask(newId).data.priority).toBe(5);
});

test("a canonical id wins even when it collides with another row's legacy_id", () => {
  const taskA = createTask(base(), "# A\n", { type: "bug" });
  const taskB = createTask(base(), "# B\n", { type: "bug" });
  // taskB's legacy_id is literally taskA's real (canonical) id.
  stampLegacyId(taskB, taskA);
  expect(loadTask(taskA).data.id).toBe(taskA);
});

test("an unknown id still errors exactly as before", () => {
  expect(() => loadTask("QA-9999")).toThrow(/Task not found: QA-9999/);
});

test("requireTaskId resolves an aliased id and returns the input unchanged when nothing matches", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");
  expect(requireTaskId("QA-0042")).toBe(newId);
  expect(requireTaskId("QA-9999")).toBe("QA-9999");
});
