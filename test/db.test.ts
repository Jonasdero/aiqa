import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb, __closeCachedDbForTests } from "../src/core/db";
import { dbPath } from "../src/core/paths";
import { createTask, importFromMarkdown, loadTask, migrateFromMarkdown, updateTask } from "../src/core/store";
import { TASK_KINDS, type TaskData } from "../src/core/task";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("getDb creates the sqlite file at the workspace root", () => {
  const db = getDb();
  db.close();
  expect(fs.existsSync(dbPath())).toBe(true);
  expect(dbPath()).toBe(path.join(tmpHome, "aiqa.sqlite"));
});

test("getDb creates tasks, regressions, events tables idempotently", () => {
  getDb().close();
  const db = getDb(); // second open must not throw on existing tables
  const names = db.query("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
  db.close();
  expect(names).toContain("tasks");
  expect(names).toContain("regressions");
  expect(names).toContain("events");
});

// Phase 10 inverted this test's premise. It used to assert that a raw INSERT of an invalid status
// THROWS, because tasks.status carried a CHECK constraint. That CHECK is gone (the legal status set
// now depends on the row's own `type`, which a static CHECK cannot express), so the guarantee moved
// out of the schema and into src/core/store.ts's four write paths. The name and body now describe
// that new truth rather than the removed constraint.
test("raw SQL can write an invalid status now that the CHECK is gone, but every store write path rejects it", () => {
  const db = getDb();
  // No CHECK left: the raw INSERT succeeds.
  expect(() =>
    db.query("INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at) VALUES ('QA-0001',1,'bug','p','not_a_status','low',100,'t','t')").run()
  ).not.toThrow();
  expect((db.query("SELECT status FROM tasks WHERE id='QA-0001'").get() as { status: string }).status).toBe("not_a_status");

  // createTask rejects it.
  expect(() =>
    createTask(
      {
        type: "bug", project: "p", status: "not_a_status", risk: "low", priority: 100, repo: "", branch: "",
        commit: "", pr: "", linear_id: "", github_issue: "", regression_required: "false",
        created_at: "t", updated_at: "t",
      },
      "body",
      {}
    )
  ).toThrow(/not_a_status/);

  // updateTask rejects it on the row that raw SQL smuggled in.
  const { data, body } = loadTask("QA-0001");
  expect(() => updateTask("QA-0001", { ...data, status: "not_a_status" }, body, "move", {})).toThrow(/not_a_status/);

  // importFromMarkdown rejects it too, leaving the row untouched.
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpHome, "tasks", "QA-0001.md"),
    "---\nid: QA-0001\ntype: bug\nproject: p\nstatus: not_a_status\nrisk: low\npriority: 100\nregression_required: false\ncreated_at: t\nupdated_at: t\n---\n# t\n"
  );
  expect(() => importFromMarkdown()).toThrow(/not_a_status/);
});

test("regressions.task_id has a foreign key to tasks", () => {
  const db = getDb();
  expect(() =>
    db.query("INSERT INTO regressions (id,seq,task_id,mode,created_at) VALUES ('REG-0001',1,'QA-9999','manual','t')").run()
  ).toThrow();
  db.close();
});


test("a fresh database gets parent_id and role columns plus idx_tasks_parent from SCHEMA", () => {
  const db = getDb();
  const columns = db.query("PRAGMA table_info(tasks)").all().map((r: any) => r.name);
  expect(columns).toContain("parent_id");
  expect(columns).toContain("role");
  const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r: any) => r.name);
  expect(indexes).toContain("idx_tasks_parent");
  db.close();
});

test("a fresh database gets idx_tasks_project from SCHEMA", () => {
  const db = getDb();
  const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r: any) => r.name);
  expect(indexes).toContain("idx_tasks_project");
  db.close();
});

test("tasks.role defaults to 'task' and is CHECK-constrained to task|epic", () => {
  const db = getDb();
  db.query(
    "INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at) VALUES ('QA-0002',2,'bug','p','backlog','low',100,'t','t')"
  ).run();
  const row = db.query("SELECT role FROM tasks WHERE id='QA-0002'").get() as any;
  expect(row.role).toBe("task");
  expect(() =>
    db.query(
      "INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at,role) VALUES ('QA-0003',3,'bug','p','backlog','low',100,'t','t','not_a_role')"
    ).run()
  ).toThrow();
  db.close();
});

test("tasks.parent_id has a foreign key to tasks(id)", () => {
  const db = getDb();
  expect(() =>
    db.query(
      "INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at,parent_id) VALUES ('QA-0004',4,'bug','p','backlog','low',100,'t','t','QA-9999')"
    ).run()
  ).toThrow();
  db.close();
});

test("a legacy database missing parent_id/role gets them added via ALTER, plus idx_tasks_parent, without errors", () => {
  // Simulate a pre-existing DB by opening once, then dropping down to the columns a legacy schema had.
  // getDb() caches its connection per dbPath() for the process lifetime, so a plain db.close() here
  // is a no-op (by design, to eliminate reopen/schema-rerun overhead on every call) — we need the
  // cache actually dropped so the next getDb() below reopens fresh and re-detects the legacy schema.
  getDb();
  __closeCachedDbForTests();
  const raw = new Database(dbPath());
  raw.exec("PRAGMA foreign_keys = OFF;");
  raw.exec(`
    CREATE TABLE tasks_legacy (
      id TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, type TEXT NOT NULL, project TEXT NOT NULL,
      status TEXT NOT NULL, risk TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 100,
      repo TEXT NOT NULL DEFAULT '', branch TEXT NOT NULL DEFAULT '', "commit" TEXT NOT NULL DEFAULT '',
      pr TEXT NOT NULL DEFAULT '', linear_id TEXT NOT NULL DEFAULT '', github_issue TEXT NOT NULL DEFAULT '',
      regression_required TEXT NOT NULL DEFAULT 'false', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT ''
    );
  `);
  raw.exec("INSERT INTO tasks_legacy (id,seq,type,project,status,risk,created_at,updated_at) VALUES ('QA-0005',5,'bug','p','backlog','low','t','t');");
  raw.exec("DROP TABLE tasks;");
  raw.exec("ALTER TABLE tasks_legacy RENAME TO tasks;");
  const legacyColumns = raw.query("PRAGMA table_info(tasks)").all().map((r: any) => r.name);
  expect(legacyColumns).not.toContain("parent_id");
  expect(legacyColumns).not.toContain("role");
  raw.close();

  expect(() => getDb()).not.toThrow();

  const db = getDb();
  const columns = db.query("PRAGMA table_info(tasks)").all().map((r: any) => r.name);
  expect(columns).toContain("parent_id");
  expect(columns).toContain("role");
  const row = db.query("SELECT role, parent_id FROM tasks WHERE id='QA-0005'").get() as any;
  expect(row.role).toBe("task");
  expect(row.parent_id).toBeNull();
  const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r: any) => r.name);
  expect(indexes).toContain("idx_tasks_parent");
  expect(indexes).toContain("idx_tasks_project");
  db.close();
});

test("getDb is idempotent when called repeatedly against a database that already has parent_id/role", () => {
  getDb().close();
  getDb().close();
  const db = getDb();
  const columns = db.query("PRAGMA table_info(tasks)").all().map((r: any) => r.name);
  expect(columns.filter((c: string) => c === "parent_id").length).toBe(1);
  expect(columns.filter((c: string) => c === "role").length).toBe(1);
  db.close();
});

test("querying tasks by project uses idx_tasks_project (not a full table scan)", () => {
  const db = getDb();
  const plan = db.query("EXPLAIN QUERY PLAN SELECT * FROM tasks WHERE project=$project").all({ $project: "p" }) as any[];
  const planText = plan.map((row) => String(row.detail)).join(" | ");
  expect(planText).toContain("idx_tasks_project");
  db.close();
});

test("getDb caches and reuses the same connection for the same dbPath()", () => {
  const first = getDb();
  const second = getDb();
  expect(second).toBe(first);
});

test("db.close() is a no-op on the cached connection: subsequent getDb() calls and queries keep working", () => {
  const db = getDb();
  db.close();
  db.close(); // calling it repeatedly must not throw or tear anything down
  expect(() => db.query("SELECT 1 as x").get()).not.toThrow();
  const again = getDb();
  expect(again).toBe(db);
  expect(again.query("SELECT 1 as x").get()).toEqual({ x: 1 });
});

test("switching AIQA_HOME yields a fresh, isolated connection keyed by the new dbPath(), and the previous connection is really closed", () => {
  const dbA = getDb();
  dbA.query(
    "INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at) VALUES ('QA-0006',6,'bug','p','backlog','low',100,'t','t')"
  ).run();

  const otherHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-"));
  process.env.AIQA_HOME = otherHome;
  try {
    const dbB = getDb();
    expect(dbB).not.toBe(dbA);
    const rows = dbB.query("SELECT id FROM tasks").all();
    expect(rows).toEqual([]); // isolated: the other home's task must not leak in

    // The previous path's real connection should have been closed when the path changed,
    // so using the stale handle now throws instead of silently touching the wrong database.
    expect(() => dbA.query("SELECT 1").get()).toThrow();
  } finally {
    process.env.AIQA_HOME = tmpHome;
    fs.rmSync(otherHome, { recursive: true, force: true });
  }

  const dbAAgain = getDb();
  const row = dbAAgain.query("SELECT id FROM tasks WHERE id='QA-0006'").get() as any;
  expect(row.id).toBe("QA-0006");
});

// --- Phase 10: the app-level validation that replaced the dropped type/status CHECKs -----------
//
// These four write paths (createTask, updateTask, importFromMarkdown, migrateFromMarkdown) are the
// ONLY thing standing between a bogus kind/status and the tasks table now that SQLite no longer
// CHECKs either column. See assertValidKindAndStatus in src/core/store.ts.

function newFields(over: Partial<TaskData> = {}): Omit<TaskData, "id"> {
  return {
    type: "bug", project: "p", status: "backlog", risk: "low", priority: 100, repo: "", branch: "",
    commit: "", pr: "", linear_id: "", github_issue: "", regression_required: "false",
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    ...over,
  } as Omit<TaskData, "id">;
}

function frontmatter(fields: Record<string, string>): string {
  const lines = Object.entries(fields).map(([k, v]) => `${k}: ${v}`).join("\n");
  return `---\n${lines}\n---\n# t\n`;
}

function writeProjection(id: string, fields: Record<string, string>): void {
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.writeFileSync(path.join(tmpHome, "tasks", `${id}.md`), frontmatter({ id, ...fields }));
}

test("createTask rejects an unknown task kind, naming the legal set", () => {
  expect(() => createTask(newFields({ type: "chore" as TaskData["type"] }), "b", {})).toThrow(
    `Invalid task kind for (new task): "chore". Must be one of: ${TASK_KINDS.join(", ")}`
  );
  expect(listTaskIds()).toEqual([]);
});

test("createTask rejects a status that exists but is outside the kind's own workflow", () => {
  // `verifying` is a real status -- it just belongs to the `operations` pipeline, not `development`.
  expect(() => createTask(newFields({ type: "bug", status: "verifying" }), "b", {})).toThrow(
    /"verifying" is not part of the "development" workflow \(task kind "bug"\)/
  );
  // The same status on an operations task is accepted.
  expect(createTask(newFields({ type: "operations", status: "verifying" }), "b", {})).toBe("QA-0001");
});

test("updateTask rejects a status outside the task's workflow", () => {
  const id = createTask(newFields({ type: "feature" }), "b", {});
  const { data, body } = loadTask(id);
  expect(() => updateTask(id, { ...data, status: "rolled_back" }, body, "move", {})).toThrow(
    /"rolled_back" is not part of the "development" workflow/
  );
  expect(loadTask(id).data.status).toBe("backlog");
});

test("updateTask rejects a KIND CHANGE that strands the current status, even though the status itself is unchanged", () => {
  const id = createTask(newFields({ type: "operations", status: "verifying" }), "b", {});
  const { data, body } = loadTask(id);
  expect(data.status).toBe("verifying");
  // Status stays exactly where it is (from === to); only `type` changes -- and `development` has no
  // `verifying`, so the row would be stranded. updateTask's UPDATE writes type=$type, so this must
  // be caught even though no status transition is being requested.
  expect(() => updateTask(id, { ...data, type: "bug" }, body, "edit", {})).toThrow(
    /"verifying" is not part of the "development" workflow \(task kind "bug"\)/
  );
  const after = loadTask(id).data;
  expect(after.type).toBe("operations");
  expect(after.status).toBe("verifying");
});

test("importFromMarkdown rejects an unknown kind and aborts the WHOLE transaction", () => {
  const first = createTask(newFields({ project: "original" }), "b", {});
  const second = createTask(newFields({ project: "original" }), "b", {});
  // The first file is a perfectly valid edit; the second carries a typo'd kind.
  writeProjection(first, { type: "bug", project: "edited", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });
  writeProjection(second, { type: "buf", project: "edited", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });

  expect(() => importFromMarkdown()).toThrow(`Invalid task kind for ${second}: "buf"`);
  // Nothing landed -- not even the valid first file.
  expect(loadTask(first).data.project).toBe("original");
  expect(loadTask(second).data.project).toBe("original");
});

test("importFromMarkdown rejects a status outside the kind's workflow and aborts the WHOLE transaction", () => {
  const first = createTask(newFields({ project: "original" }), "b", {});
  const second = createTask(newFields({ project: "original" }), "b", {});
  writeProjection(first, { type: "bug", project: "edited", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });
  writeProjection(second, { type: "bug", project: "edited", status: "verifying", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });

  expect(() => importFromMarkdown()).toThrow(/"verifying" is not part of the "development" workflow/);
  expect(loadTask(first).data.project).toBe("original");
  expect(loadTask(second).data.project).toBe("original");
});

test("migrateFromMarkdown rejects an unknown kind and imports nothing", () => {
  writeProjection("QA-0001", { type: "bug", project: "p", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });
  writeProjection("QA-0002", { type: "buf", project: "p", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });

  expect(() => migrateFromMarkdown({})).toThrow('Invalid task kind for QA-0002: "buf"');
  expect(listTaskIds()).toEqual([]);
});

test("migrateFromMarkdown rejects a status outside the kind's workflow and imports nothing", () => {
  writeProjection("QA-0001", { type: "bug", project: "p", status: "backlog", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });
  writeProjection("QA-0002", { type: "research", project: "p", status: "needs_regression", risk: "low", priority: "100", regression_required: "false", created_at: "t", updated_at: "t" });

  expect(() => migrateFromMarkdown({})).toThrow(/"needs_regression" is not part of the "general" workflow/);
  expect(listTaskIds()).toEqual([]);
});

function listTaskIds(): string[] {
  const db = getDb();
  return (db.query("SELECT id FROM tasks ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
}
