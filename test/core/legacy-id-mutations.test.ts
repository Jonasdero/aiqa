import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, loadTask, deleteTask, importFromMarkdown, migrateFromMarkdown, renderTaskMarkdown } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { taskFilePath } from "../../src/core/task";
import { tasksDir } from "../../src/core/paths";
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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-legacy-id-mut-"));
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

function latestEvent(): { command: string; task_id: string | null } {
  const db = getDb();
  try {
    return db.query("SELECT command, task_id FROM events ORDER BY id DESC LIMIT 1").get() as { command: string; task_id: string | null };
  } finally {
    db.close();
  }
}

// Fix 1 (B1)
test("deleteTask resolves an aliased id to the canonical id before deleting", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");
  deleteTask("QA-0042");
  expect(() => loadTask(newId)).toThrow(/Task not found/);
  expect(fs.existsSync(taskFilePath(newId))).toBe(false);
  const ev = latestEvent();
  expect(ev.command).toBe("task_deleted");
  expect(ev.task_id).toBe(newId);
});

test("deleteTask enforces the cascade guard using the canonical id when called via an alias", () => {
  const parentId = createTask(base({ role: "epic" }), "# Parent\n", { type: "bug" });
  createTask(base({ parent_id: parentId }), "# Child\n", { type: "bug" });
  stampLegacyId(parentId, "QA-0099");
  expect(() => deleteTask("QA-0099")).toThrow(/has 1 child task\(s\)/);
});

// Fix 2 (part of B4)
test("importFromMarkdown restores legacy_id from a projection's frontmatter", () => {
  const newId = createTask(base(), "# Task\n", { type: "bug" });
  stampLegacyId(newId, "QA-0042");
  const { data, body } = loadTask(newId);
  fs.mkdirSync(tasksDir(), { recursive: true });
  fs.writeFileSync(taskFilePath(newId), renderTaskMarkdown(data, body));
  // Simulate a stale DB that lost the alias (e.g. a restore from an older backup).
  stampLegacyId(newId, "");
  const db = getDb();
  try {
    db.query("UPDATE tasks SET legacy_id=NULL WHERE id=$id").run({ $id: newId });
  } finally {
    db.close();
  }
  expect(() => loadTask("QA-0042")).toThrow(/Task not found/);
  importFromMarkdown(newId);
  expect(loadTask("QA-0042").data.id).toBe(newId);
});

// Fix 3 (R8)
test("migrateFromMarkdown rejects an invalid legacy_id and leaves the database unchanged", () => {
  fs.mkdirSync(tasksDir(), { recursive: true });
  const at = nowIso();
  const record: Record<string, string> = {
    id: "AIQA-0001", type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: "100", repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at, parent_id: "", role: "task",
    legacy_id: "../../etc/passwd",
  };
  const lines = Object.entries(record).map(([k, v]) => `${k}: ${v}`);
  const content = `---\n${lines.join("\n")}\n---\n# Bad legacy id\n`;
  fs.writeFileSync(path.join(tasksDir(), "AIQA-0001.md"), content);

  expect(() => migrateFromMarkdown({})).toThrow();

  const db = getDb();
  try {
    const count = (db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
    expect(count).toBe(0);
  } finally {
    db.close();
  }
});

// F11: a canonical id minted later must never shadow another task's legacy alias.
function writeProjection(id: string, legacyId: string): void {
  fs.mkdirSync(tasksDir(), { recursive: true });
  const at = nowIso();
  const record: Record<string, string> = {
    id, type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: "100", repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at, parent_id: "", role: "task",
    legacy_id: legacyId,
  };
  const lines = Object.entries(record).map(([k, v]) => `${k}: ${v}`);
  fs.writeFileSync(path.join(tasksDir(), `${id}.md`), `---\n${lines.join("\n")}\n---\n# ${id}\n`);
}

test("migrateFromMarkdown reserves a migrated alias's number so a new task never gets that canonical id", () => {
  writeProjection("AIQA-0001", "QA-0500");
  migrateFromMarkdown({});
  const newId = createTask(base(), "# New\n", { type: "bug" });
  expect(Number(newId.split("-")[1])).toBeGreaterThan(500);
  expect(loadTask("QA-0500").data.id).toBe("AIQA-0001");
});

test("migrateFromMarkdown rejects a legacy_id equal to another migrated task's canonical id", () => {
  writeProjection("AIQA-0001", "AIQA-0002");
  writeProjection("AIQA-0002", "");
  expect(() => migrateFromMarkdown({})).toThrow(/collides/);
});

test("importFromMarkdown rejects a legacy_id that equals another task's canonical id or alias", () => {
  const a = createTask(base(), "# A\n", { type: "bug" });
  const b = createTask(base(), "# B\n", { type: "bug" });
  stampLegacyId(b, "QA-0900");
  const editLegacy = (legacy: string) => {
    const { data, body } = loadTask(a);
    fs.mkdirSync(tasksDir(), { recursive: true });
    fs.writeFileSync(taskFilePath(a), renderTaskMarkdown({ ...data, legacy_id: legacy }, body));
  };
  editLegacy(b);
  expect(() => importFromMarkdown(a)).toThrow(/collides/);
  editLegacy("QA-0900");
  expect(() => importFromMarkdown(a)).toThrow(/collides/);
  expect(loadTask(a).data.legacy_id ?? null).toBeNull();
});

test("importFromMarkdown reserves a newly set alias's number in the id counter", () => {
  const a = createTask(base(), "# A\n", { type: "bug" });
  const { data, body } = loadTask(a);
  fs.mkdirSync(tasksDir(), { recursive: true });
  fs.writeFileSync(taskFilePath(a), renderTaskMarkdown({ ...data, legacy_id: "QA-0700" }, body));
  importFromMarkdown(a);
  const next = createTask(base(), "# N\n", { type: "bug" });
  expect(Number(next.split("-")[1])).toBeGreaterThan(700);
});

test("a re-seeded id counter stays above every legacy alias number", () => {
  const a = createTask(base(), "# A\n", { type: "bug" });
  stampLegacyId(a, "QA-0800");
  const db = getDb();
  try { db.query("DELETE FROM id_counters WHERE prefix='QA'").run(); } finally { db.close(); }
  const next = createTask(base(), "# N\n", { type: "bug" });
  expect(Number(next.split("-")[1])).toBeGreaterThan(800);
});
