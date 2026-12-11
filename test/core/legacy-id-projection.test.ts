import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, exportAllProjections, loadTask, migrateFromMarkdown } from "../../src/core/store";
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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-legacy-id-proj-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function stampLegacyId(taskId: string, legacyId: string): void {
  const db = getDb();
  try {
    db.query("UPDATE tasks SET legacy_id=$legacy WHERE id=$id").run({ $legacy: legacyId, $id: taskId });
  } finally {
    db.close();
  }
}

test("a task's legacy_id survives export markdown -> db migrate --force with its alias intact", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");

  exportAllProjections();
  const projection = fs.readFileSync(path.join(tmpHome, "tasks", `${newId}.md`), "utf-8");
  expect(projection).toContain("legacy_id: QA-0042");

  migrateFromMarkdown({ force: true });
  expect(loadTask(newId).data.id).toBe(newId);
  expect(loadTask("QA-0042").data.id).toBe(newId);
});
