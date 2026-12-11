import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, exportAllProjections, migrateFromMarkdown, queryTasks, upsertProjectProfile } from "../../src/core/store";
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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-migrate-seq-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("two prefixed projects round-trip export markdown -> db migrate --force without a seq collision", () => {
  upsertProjectProfile("aiqa", { prefix: "AIQA" });
  upsertProjectProfile("tail", { prefix: "TAIL" });

  createTask(base({ project: "aiqa" }), "# A1\n", { type: "bug" });
  createTask(base({ project: "aiqa" }), "# A2\n", { type: "bug" });
  createTask(base({ project: "tail" }), "# T1\n", { type: "bug" });
  createTask(base({ project: "tail" }), "# T2\n", { type: "bug" });

  // Both projects' ids restart from 0001, exercising the exact collision migrateFromMarkdown's old
  // seqOf(id)-derived seq would hit against the tasks.seq UNIQUE column.
  const idsBefore = queryTasks().map((t) => t.id).sort();
  expect(idsBefore).toEqual(["AIQA-0001", "AIQA-0002", "TAIL-0001", "TAIL-0002"]);

  exportAllProjections();
  expect(() => migrateFromMarkdown({ force: true })).not.toThrow();

  const idsAfter = queryTasks().map((t) => t.id).sort();
  expect(idsAfter).toEqual(idsBefore);
});

test("migration raises the global row sequence above restored tasks with other prefixes", () => {
  upsertProjectProfile("aiqa", { prefix: "AIQA" });
  for (let i = 0; i < 4; i++) createTask(base({ project: "aiqa" }), `# Task ${i}\n`, { type: "bug" });
  exportAllProjections();
  const db = getDb();
  db.query("UPDATE id_counters SET next_seq=2 WHERE prefix='QA'").run();
  migrateFromMarkdown({ force: true });
  expect(() => createTask(base({ project: "aiqa" }), "# New\n", { type: "bug" })).not.toThrow();
  expect(queryTasks()).toHaveLength(5);
});
