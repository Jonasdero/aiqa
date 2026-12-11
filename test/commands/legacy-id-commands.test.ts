import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, loadTask, requireTaskId } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { runLink } from "../../src/commands/link";
import { runDependsAdd } from "../../src/commands/depends";
import { runEvidenceList } from "../../src/commands/evidence";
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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-legacy-id-cmds-"));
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

test("runLink resolves an old id passed as the epic parent", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  stampLegacyId(epic, "QA-0009");
  const child = createTask(base(), "# Child\n", { type: "bug" });

  runLink(child, { parentId: "QA-0009" });

  expect(loadTask(child).data.parent_id).toBe(epic);
});

test("runDependsAdd resolves old ids on both sides", () => {
  const a = createTask(base(), "# A\n", { type: "bug" });
  const b = createTask(base(), "# B\n", { type: "bug" });
  stampLegacyId(a, "QA-0011");
  stampLegacyId(b, "QA-0012");

  expect(() => runDependsAdd("QA-0011", "QA-0012")).not.toThrow();
});

test("runEvidenceList resolves an old id to the canonical evidence directory", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  stampLegacyId(id, "QA-0021");
  expect(() => runEvidenceList("QA-0021")).not.toThrow();
  expect(requireTaskId("QA-0021")).toBe(id);
});
