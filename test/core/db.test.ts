import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyMigrations, backfillEventZones, getDb, __closeCachedDbForTests } from "../../src/core/db";
import { dbPath } from "../../src/core/paths";
import { LEGACY_POLICY, POLICY_COLUMNS, POLICY_KEYS, resolveTaskPolicy } from "../../src/core/policy";

const REAL_MIGRATIONS_DIR = path.join(import.meta.dir, "../../src/core/migrations");
const MIGRATION_001_PATH = path.join(REAL_MIGRATIONS_DIR, "001_initial.sql");

test("concurrent migration initializers apply each version once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-migration-race-"));
  const dbFile = path.join(dir, "db.sqlite");
  const start = path.join(dir, "start");
  const modulePath = path.resolve(import.meta.dir, "../../src/core/db.ts");
  const code = `import { Database } from 'bun:sqlite'; import { applyMigrations } from ${JSON.stringify(modulePath)}; import fs from 'node:fs'; while (!fs.existsSync(${JSON.stringify(start)})) Bun.sleepSync(1); const db = new Database(${JSON.stringify(dbFile)}); db.exec('PRAGMA busy_timeout=5000'); applyMigrations(db, ${JSON.stringify(REAL_MIGRATIONS_DIR)}); db.close();`;
  try {
    const children = Array.from({ length: 6 }, () => Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "pipe" }));
    fs.writeFileSync(start, "go");
    const results = await Promise.all(children.map(async (child) => ({ code: await child.exited, stderr: await new Response(child.stderr).text() })));
    expect(results.filter((r) => r.code !== 0)).toEqual([]);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("checking applied migrations does not block behind an unrelated writer", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-migration-reader-"));
  const file = path.join(dir, "db.sqlite");
  const reader = new Database(file);
  const writer = new Database(file);
  try {
    reader.exec("PRAGMA busy_timeout=50");
    applyMigrations(reader);
    writer.exec("BEGIN IMMEDIATE");
    expect(() => applyMigrations(reader)).not.toThrow();
    writer.exec("ROLLBACK");
  } finally {
    writer.close();
    reader.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function sha256(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

function tableInfo(db: Database, table: string): Array<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }> {
  return db.query(`PRAGMA table_info(${table})`).all() as Array<{
    name: string;
    type: string;
    notnull: number;
    dflt_value: unknown;
    pk: number;
  }>;
}

function tableDdl(db: Database, table: string): string {
  const row = db.query("SELECT sql FROM sqlite_master WHERE type='table' AND name=$name").get({ $name: table }) as
    | { sql: string | null }
    | null;
  return row?.sql ?? "";
}

// The exact PRAGMA table_info order src/core/db.ts's rebuild produces. Asserted (rather than just
// spot-checked) so a canonical-shape edit that reorders or drops a column can't slip through.
const CANONICAL_TASKS_COLUMN_ORDER = [
  "id", "seq", "type", "project", "status", "risk", "priority", "repo", "branch", "commit",
  "pr", "linear_id", "github_issue", "regression_required", "created_at", "updated_at", "body",
  "parent_id", "role", "claimed_by", "claimed_until", "zone", "version", "legacy_id",
] as const;

function schemaMigrationsRows(db: Database): Array<{ version: number; name: string; checksum: string; applied_at: string }> {
  return db.query("SELECT version, name, checksum, applied_at FROM schema_migrations ORDER BY version").all() as Array<{
    version: number;
    name: string;
    checksum: string;
    applied_at: string;
  }>;
}

// Tables migration 001 creates; used to diff fresh-vs-legacy schemas and to enumerate what a
// legacy fixture DB should end up with after migrating.
const SCHEMA_TABLES = [
  "tasks",
  "regressions",
  "task_dependencies",
  "task_related",
  "events",
  "papercuts",
  "verification_runs",
  "task_scope",
  "task_policy",
  "project_profiles",
  "attempts",
  "task_templates",
  "principals",
  "principal_tokens",
  "idempotency_records",
  "reviews",
  "task_links",
];

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("fresh database applies migration 001 and records it in schema_migrations", () => {
  const db = getDb();

  const rows = schemaMigrationsRows(db);
  expect(rows.length).toBe(13);
  expect(rows[0].version).toBe(1);
  expect(rows[0].name).toBe("initial");
  expect(rows[0].checksum).toBe(sha256(fs.readFileSync(MIGRATION_001_PATH, "utf8")));
  expect(typeof rows[0].applied_at).toBe("string");
  expect(rows[0].applied_at.length).toBeGreaterThan(0);
  expect(rows[1].version).toBe(2);
  expect(rows[1].name).toBe("principals");
  expect(rows[2].version).toBe(3);
  expect(rows[2].name).toBe("task_leases");
  expect(rows[3].version).toBe(4);
  expect(rows[3].name).toBe("idempotency");
  expect(rows[4].version).toBe(5);
  expect(rows[4].name).toBe("reviews");
  expect(rows[5].version).toBe(6);
  expect(rows[5].name).toBe("task_links");
  expect(rows[6].version).toBe(7);
  expect(rows[6].name).toBe("outbox");
  expect(rows[7].version).toBe(8);
  expect(rows[7].name).toBe("id_counters");
  expect(rows[8].version).toBe(9);
  expect(rows[8].name).toBe("project_prefix");
  expect(rows[9].version).toBe(10);
  expect(rows[9].name).toBe("task_legacy_id");
  expect(rows[10].version).toBe(11);
  expect(rows[10].name).toBe("events_jsonl_watermark");

  // Full schema landed.
  const taskColumns = tableInfo(db, "tasks").map((c) => c.name);
  expect(taskColumns).toContain("id");
  expect(taskColumns).toContain("status");
  expect(taskColumns).toContain("parent_id");
  expect(taskColumns).toContain("role");
  expect(taskColumns).toContain("claimed_by");
  expect(taskColumns).toContain("claimed_until");
  expect(taskColumns).toContain("zone");
  expect(taskColumns).toContain("version");

  const idempotencyColumns = tableInfo(db, "idempotency_records").map((c) => c.name);
  expect(idempotencyColumns).toEqual(
    expect.arrayContaining([
      "principal_id", "operation", "idempotency_key", "request_hash", "response_status", "response_body", "created_at", "completed_at", "expires_at",
    ])
  );
  expect(tableInfo(db, "task_links").map((c) => c.name)).toEqual([
    "id", "seq", "task_id", "system", "relation", "external_id", "url", "metadata", "created_at",
  ]);
});

test("phase 4: a legacy DB without tasks.version gains it via ensureColumn, defaulting every existing row to 1, and reopening twice is idempotent and never resets it", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildLegacyFixtureDb(file); // predates tasks.version entirely (see buildLegacyFixtureDb)

  const db = getDb();
  const versionCol = tableInfo(db, "tasks").find((c) => c.name === "version");
  expect(versionCol).toBeDefined();
  const row = db.query("SELECT version FROM tasks WHERE id='QA-0001'").get() as { version: number };
  expect(row.version).toBe(1);

  // Bump it, close, reopen twice -- ensureColumn's no-op-if-exists guard must never reset it.
  db.exec("UPDATE tasks SET version = 5 WHERE id = 'QA-0001';");
  __closeCachedDbForTests();
  getDb();
  __closeCachedDbForTests();
  const reopened = getDb();
  const rowAfter = reopened.query("SELECT version FROM tasks WHERE id='QA-0001'").get() as { version: number };
  expect(rowAfter.version).toBe(5);
});

// --- Phase 9: generalized task_policy columns -------------------------------------------------

// A legacy fixture whose `task_policy` table carries ONLY the Phase 8 column, with an
// operator-enabled row already in it -- the exact shape Phase 9's six ensureColumn ALTERs must
// backfill without disturbing existing data.
function buildPhase8PolicyFixtureDb(file: string): void {
  const db = new Database(file);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
      project TEXT NOT NULL,
      status TEXT NOT NULL,
      risk TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE task_policy (
      task_id TEXT PRIMARY KEY REFERENCES tasks(id),
      require_independent_reviewer TEXT NOT NULL DEFAULT 'false' CHECK (require_independent_reviewer IN ('true','false')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.query(
    `INSERT INTO tasks (id,seq,type,project,status,risk,created_at,updated_at,body)
     VALUES ('QA-0001',1,'bug','legacy-project','backlog','high','t','t','legacy body')`
  ).run();
  db.query(
    `INSERT INTO task_policy (task_id, require_independent_reviewer, created_at, updated_at)
     VALUES ('QA-0001','true','t','t')`
  ).run();
  db.close();
}

test("phase 9: a legacy task_policy row gains the six new columns as 'false' while its existing require_independent_reviewer='true' survives", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildPhase8PolicyFixtureDb(file);

  const db = getDb();
  const columns = tableInfo(db, "task_policy").map((c) => c.name);
  for (const key of POLICY_KEYS) expect(columns).toContain(POLICY_COLUMNS[key]);

  const row = db.query("SELECT * FROM task_policy WHERE task_id='QA-0001'").get() as Record<string, string>;
  expect(row.require_independent_reviewer).toBe("true");
  for (const key of POLICY_KEYS) {
    if (key === "requireIndependentReviewer") continue;
    expect(row[POLICY_COLUMNS[key]]).toBe("false");
  }

  // resolveTaskPolicy reads the row: exactly the one operator-set flag is on.
  expect(resolveTaskPolicy(db, "QA-0001")).toEqual({ ...LEGACY_POLICY, requireIndependentReviewer: true });
});

test("phase 9: reopening twice is idempotent and never resets an operator-set 'true'", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildPhase8PolicyFixtureDb(file);

  const db = getDb();
  db.exec("UPDATE task_policy SET require_human_approval='true' WHERE task_id='QA-0001';");
  __closeCachedDbForTests();
  getDb();
  __closeCachedDbForTests();
  const reopened = getDb();
  const row = reopened.query("SELECT require_human_approval FROM task_policy WHERE task_id='QA-0001'").get() as {
    require_human_approval: string;
  };
  expect(row.require_human_approval).toBe("true");
});

test("phase 9: each new task_policy column's CHECK constraint rejects a non-boolean value", () => {
  const db = getDb();
  db.query(
    `INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at,body)
     VALUES ('QA-0001',1,'bug','p','backlog','low',100,'t','t','')`
  ).run();
  db.query("INSERT INTO task_policy (task_id, created_at, updated_at) VALUES ('QA-0001','t','t')").run();
  for (const key of POLICY_KEYS) {
    expect(() =>
      db.exec(`UPDATE task_policy SET ${POLICY_COLUMNS[key]}='maybe' WHERE task_id='QA-0001';`)
    ).toThrow(/CHECK/i);
  }
});

test("phase 9: a legacy task with NO task_policy row still has no row after open (no backfill), and resolves to LEGACY_POLICY", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildLegacyFixtureDb(file); // has no task_policy table at all

  const db = getDb();
  const rows = db.query("SELECT task_id FROM task_policy").all();
  expect(rows.length).toBe(0);
  expect(resolveTaskPolicy(db, "QA-0001")).toEqual(LEGACY_POLICY);
});

// T-M4: the single most load-bearing migration test in Phase 9. The ALTER defaults in
// src/core/db.ts and LEGACY_POLICY in src/core/policy.ts are two independently-written default
// sets that MUST agree -- "absence of a row" and "a pre-Phase-9 row" have to mean the same thing,
// or a legacy task silently gets a policy nobody chose.
test("T-M4: every task_policy column's schema default agrees with the corresponding LEGACY_POLICY field", () => {
  const db = getDb();
  const info = tableInfo(db, "task_policy");
  for (const key of POLICY_KEYS) {
    const col = info.find((c) => c.name === POLICY_COLUMNS[key]);
    expect(col).toBeDefined();
    // dflt_value comes back as the SQL literal, i.e. including its quotes.
    const schemaDefault = String(col?.dflt_value).replace(/^'|'$/g, "") === "true";
    expect(schemaDefault).toBe(LEGACY_POLICY[key]);
    expect(col?.notnull).toBe(1);
  }
});

test("reopening an up-to-date database applies no migrations and records no duplicate rows", () => {
  getDb();
  __closeCachedDbForTests();
  const db = getDb();

  const rows = schemaMigrationsRows(db);
  expect(rows.length).toBe(13);
  expect(rows[0].version).toBe(1);
  expect(rows[1].version).toBe(2);
  expect(rows[2].version).toBe(3);
  expect(rows[3].version).toBe(4);
  expect(rows[4].version).toBe(5);
});

test("repeated open/close of the same DB never re-runs or duplicates migrations", () => {
  for (let i = 0; i < 5; i++) {
    getDb();
    __closeCachedDbForTests();
  }
  const db = getDb();
  const rows = schemaMigrationsRows(db);
  expect(rows.length).toBe(13);
});

test("a tampered recorded checksum throws a hard error on next open instead of silently reapplying", () => {
  const db = getDb();
  db.exec("UPDATE schema_migrations SET checksum = 'deadbeef-tampered' WHERE version = 1;");
  __closeCachedDbForTests();

  expect(() => getDb()).toThrow(/checksum/i);
});

test("applying a failing migration rolls back both its DDL and its schema_migrations row", () => {
  const badDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-badmigrations-"));
  fs.copyFileSync(MIGRATION_001_PATH, path.join(badDir, "001_initial.sql"));
  fs.writeFileSync(path.join(badDir, "002_broken.sql"), "CREATE TABLE broken_table (id TEXT NOT A VALID COLUMN DEF;");

  try {
    const dbFile = path.join(tmpHome, "rollback-test.sqlite");
    const db = new Database(dbFile);
    db.exec("PRAGMA foreign_keys = ON;");

    expect(() => applyMigrations(db, badDir)).toThrow();

    const rows = schemaMigrationsRows(db);
    expect(rows.length).toBe(1);
    expect(rows[0].version).toBe(1);

    const brokenTable = db
      .query("SELECT name FROM sqlite_master WHERE type='table' AND name='broken_table'")
      .get();
    expect(brokenTable).toBeNull();

    db.close();
  } finally {
    fs.rmSync(badDir, { recursive: true, force: true });
  }
});

function buildLegacyFixtureDb(file: string): void {
  // Mimics a database created by a version of this tool that predates the migration framework
  // AND predates parent_id/role/claimed_by/claimed_until on tasks and actor on
  // events/verification_runs -- i.e. the oldest shape ensureColumns()/ensureColumn() were written
  // to backfill. Deliberately has NO schema_migrations table.
  const db = new Database(file);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
      project TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('backlog', 'ready_for_ai', 'in_progress', 'ready_for_manual_test', 'manual_test_failed', 'needs_regression', 'ready_for_final_review', 'done', 'blocked', 'archived')),
      risk TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 100,
      repo TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      "commit" TEXT NOT NULL DEFAULT '',
      pr TEXT NOT NULL DEFAULT '',
      linear_id TEXT NOT NULL DEFAULT '',
      github_issue TEXT NOT NULL DEFAULT '',
      regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE regressions (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      mode TEXT NOT NULL CHECK (mode IN ('manual','command')),
      command TEXT NOT NULL DEFAULT '',
      expected TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE TABLE events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT NOT NULL,
      command TEXT NOT NULL,
      task_id TEXT,
      detail TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE verification_runs (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      task_id TEXT NOT NULL REFERENCES tasks(id),
      command TEXT NOT NULL,
      exit_code INTEGER NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      commit_hash TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
  `);
  db.query(
    `INSERT INTO tasks (id, seq, type, project, status, risk, created_at, updated_at, body)
     VALUES ($id, $seq, $type, $project, $status, $risk, $created_at, $updated_at, $body)`
  ).run({
    $id: "QA-0001",
    $seq: 1,
    $type: "bug",
    $project: "legacy-project",
    $status: "backlog",
    $risk: "low",
    $created_at: "2020-01-01T00:00:00.000Z",
    $updated_at: "2020-01-01T00:00:00.000Z",
    $body: "pre-existing legacy task body",
  });
  db.close();
}

test("a legacy pre-migration-framework database migrates cleanly with no data loss and no duplicate-column errors", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildLegacyFixtureDb(file);

  expect(() => getDb()).not.toThrow();
  const db = getDb();

  const rows = schemaMigrationsRows(db);
  expect(rows.length).toBe(13);
  expect(rows[0].version).toBe(1);
  expect(rows[1].version).toBe(2);
  expect(rows[1].name).toBe("principals");
  expect(rows[2].version).toBe(3);
  expect(rows[2].name).toBe("task_leases");
  expect(rows[3].version).toBe(4);
  expect(rows[3].name).toBe("idempotency");
  expect(rows[4].version).toBe(5);
  expect(rows[4].name).toBe("reviews");
  expect(rows[5].version).toBe(6);
  expect(rows[5].name).toBe("task_links");
  expect(rows[6].version).toBe(7);
  expect(rows[6].name).toBe("outbox");
  expect(rows[7].version).toBe(8);
  expect(rows[7].name).toBe("id_counters");
  expect(rows[8].version).toBe(9);
  expect(rows[8].name).toBe("project_prefix");

  // id_counters landed on this upgraded (not fresh) database too.
  const idCountersColumns = tableInfo(db, "id_counters").map((c) => c.name);
  expect(idCountersColumns).toEqual(["prefix", "next_seq"]);

  // Pre-existing data untouched.
  const task = db.query("SELECT * FROM tasks WHERE id = 'QA-0001'").get() as Record<string, unknown>;
  expect(task).not.toBeNull();
  expect(task.project).toBe("legacy-project");
  expect(task.body).toBe("pre-existing legacy task body");

  // Legacy-predating columns backfilled by ensureColumns() without error.
  const taskColumns = tableInfo(db, "tasks").map((c) => c.name);
  expect(taskColumns).toContain("parent_id");
  expect(taskColumns).toContain("role");
  expect(taskColumns).toContain("claimed_by");
  expect(taskColumns).toContain("claimed_until");
  expect(taskColumns).toContain("zone");

  const eventColumns = tableInfo(db, "events").map((c) => c.name);
  expect(eventColumns).toContain("actor");
  const verificationColumns = tableInfo(db, "verification_runs").map((c) => c.name);
  expect(verificationColumns).toContain("actor");

  // Migration 002's principals/principal_tokens tables backfilled cleanly onto the legacy DB too.
  const principalColumns = tableInfo(db, "principals").map((c) => c.name);
  expect(principalColumns).toEqual(
    expect.arrayContaining(["id", "seq", "name", "type", "disabled_at", "created_at", "updated_at"])
  );
  const tokenColumns = tableInfo(db, "principal_tokens").map((c) => c.name);
  expect(tokenColumns).toEqual(
    expect.arrayContaining([
      "id", "seq", "principal_id", "token_prefix", "token_hash", "scopes", "zones", "expires_at", "revoked_at", "created_at",
    ])
  );
});

test("fresh and legacy databases produce identical PRAGMA table_info for every schema table", () => {
  // Fresh DB.
  const freshHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-fresh-"));
  process.env.AIQA_HOME = freshHome;
  __closeCachedDbForTests();
  const freshDb = getDb();
  const freshInfo = new Map(SCHEMA_TABLES.map((t) => [t, tableInfo(freshDb, t)]));
  __closeCachedDbForTests();
  fs.rmSync(freshHome, { recursive: true, force: true });

  // Legacy DB, migrated up.
  const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-legacy-"));
  process.env.AIQA_HOME = legacyHome;
  const legacyFile = dbPath();
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  buildLegacyFixtureDb(legacyFile);
  const legacyDb = getDb();
  const legacyInfo = new Map(SCHEMA_TABLES.map((t) => [t, tableInfo(legacyDb, t)]));
  __closeCachedDbForTests();
  fs.rmSync(legacyHome, { recursive: true, force: true });

  for (const table of SCHEMA_TABLES) {
    expect(legacyInfo.get(table)).toEqual(freshInfo.get(table));
  }
});

test("principals table enforces the type CHECK, UNIQUE(name), and idempotent reopen", () => {
  const db = getDb();
  db.query(
    "INSERT INTO principals (id,seq,name,type,disabled_at,created_at,updated_at) VALUES ('PRIN-0001',1,'alice','human',NULL,'t','t')"
  ).run();

  expect(() =>
    db
      .query(
        "INSERT INTO principals (id,seq,name,type,disabled_at,created_at,updated_at) VALUES ('PRIN-0002',2,'alice','human',NULL,'t','t')"
      )
      .run()
  ).toThrow(/UNIQUE/i);

  expect(() =>
    db
      .query(
        "INSERT INTO principals (id,seq,name,type,disabled_at,created_at,updated_at) VALUES ('PRIN-0003',3,'bob','robot',NULL,'t','t')"
      )
      .run()
  ).toThrow(/CHECK/i);

  __closeCachedDbForTests();
  const reopened = getDb();
  const rows = reopened.query("SELECT name FROM principals").all() as Array<{ name: string }>;
  expect(rows.map((r) => r.name)).toEqual(["alice"]);
});

test("principal_tokens table enforces the principal_id FK and UNIQUE(token_hash)", () => {
  const db = getDb();
  db.query(
    "INSERT INTO principals (id,seq,name,type,disabled_at,created_at,updated_at) VALUES ('PRIN-0001',1,'alice','human',NULL,'t','t')"
  ).run();
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-0001',1,'PRIN-0001','prefix01','hash01','[]','[]',NULL,NULL,'t')`
  ).run();

  expect(() =>
    db
      .query(
        `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
         VALUES ('PTOK-0002',2,'PRIN-0001','prefix02','hash01','[]','[]',NULL,NULL,'t')`
      )
      .run()
  ).toThrow(/UNIQUE/i);

  expect(() =>
    db
      .query(
        `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
         VALUES ('PTOK-0003',3,'PRIN-does-not-exist','prefix03','hash03','[]','[]',NULL,NULL,'t')`
      )
      .run()
  ).toThrow(/FOREIGN KEY/i);
});

// --- Phase 5 (docs/architecture/agent-work-ledger-plan.md Section 9): WAL pragmas -------------

test("getDb() puts a fresh database in WAL mode, read back via db.query(...).get() (FIX S3)", () => {
  const db = getDb();
  const row = db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
  expect(row?.journal_mode).toBe("wal");
});

test("AIQA_SQLITE_JOURNAL=delete skips the WAL pragma entirely on a fresh database", () => {
  process.env.AIQA_SQLITE_JOURNAL = "delete";
  try {
    const db = getDb();
    const row = db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null;
    expect(row?.journal_mode).not.toBe("wal");
  } finally {
    delete process.env.AIQA_SQLITE_JOURNAL;
  }
});

// --- Phase 10: the one-time CHECK-dropping table rebuild (src/core/db.ts) ---------------------

const PRE_PHASE10_STATUS_CHECK =
  "CHECK (status IN ('backlog', 'ready_for_ai', 'in_progress', 'ready_for_manual_test', " +
  "'manual_test_failed', 'needs_regression', 'ready_for_final_review', 'done', 'blocked', 'archived'))";

function backupFilesIn(dir: string): string[] {
  return fs.readdirSync(dir).filter((f) => /\.pre-phase10-.+\.bak$/.test(f));
}

// Turns an ALREADY-REBUILT (CHECK-free) `tasks` table back into its pre-Phase-10, CHECK-carrying
// shape, preserving every row and every child row. This is how these tests get a database that is
// otherwise fully migrated -- real child rows in all nine referencing tables, real zone/version
// values -- but still needs the rebuild: a fresh getDb() would have rebuilt it on the very first
// open, before any of that data could exist.
function reintroduceTasksChecks(file: string): void {
  const db = new Database(file);
  db.exec("PRAGMA foreign_keys = OFF;");
  db.exec(`CREATE TABLE tasks_checked (
    id TEXT PRIMARY KEY,
    seq INTEGER NOT NULL UNIQUE,
    type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
    project TEXT NOT NULL,
    status TEXT NOT NULL ${PRE_PHASE10_STATUS_CHECK},
    risk TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 100,
    repo TEXT NOT NULL DEFAULT '',
    branch TEXT NOT NULL DEFAULT '',
    "commit" TEXT NOT NULL DEFAULT '',
    pr TEXT NOT NULL DEFAULT '',
    linear_id TEXT NOT NULL DEFAULT '',
    github_issue TEXT NOT NULL DEFAULT '',
    regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    parent_id TEXT REFERENCES tasks(id),
    role TEXT NOT NULL DEFAULT 'task' CHECK (role IN ('task','epic')),
    claimed_by TEXT,
    claimed_until TEXT,
    zone TEXT NOT NULL DEFAULT 'local',
    version INTEGER NOT NULL DEFAULT 1
  );`);
  const cols =
    `id,seq,type,project,status,risk,priority,repo,branch,"commit",pr,linear_id,github_issue,` +
    `regression_required,created_at,updated_at,body,parent_id,role,claimed_by,claimed_until,zone,version`;
  db.exec(`INSERT INTO tasks_checked (${cols}) SELECT ${cols} FROM tasks;`);
  db.exec("DROP TABLE tasks;");
  db.exec("ALTER TABLE tasks_checked RENAME TO tasks;");
  db.close();
}

function reintroduceTaskTemplatesChecks(file: string): void {
  const db = new Database(file);
  db.exec(`CREATE TABLE task_templates_checked (
    project TEXT NOT NULL,
    type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
    risk TEXT NOT NULL,
    criteria TEXT NOT NULL DEFAULT '[]',
    testplan TEXT NOT NULL DEFAULT '[]',
    regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (project, type, risk)
  );`);
  const cols = "project,type,risk,criteria,testplan,regression_required,created_at,updated_at";
  db.exec(`INSERT INTO task_templates_checked (${cols}) SELECT ${cols} FROM task_templates;`);
  db.exec("DROP TABLE task_templates;");
  db.exec("ALTER TABLE task_templates_checked RENAME TO task_templates;");
  db.close();
}


// Seeds one row in EVERY table that REFERENCES tasks(id), plus a parent_id self-reference, so the
// rebuild has something real to lose. `principals` is seeded first because task_leases and reviews
// reference it.
function seedTaskGraph(db: Database): void {
  db.exec(`
    INSERT INTO principals (id,seq,name,type,created_at,updated_at) VALUES ('PRIN-0001',1,'n','human','t','t');
    INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at,body,role,zone,version)
      VALUES ('QA-0001',1,'bug','p','backlog','low',100,'t','t','epic body','epic','team-a',7);
    INSERT INTO tasks (id,seq,type,project,status,risk,priority,created_at,updated_at,body,parent_id)
      VALUES ('QA-0002',2,'feature','p','backlog','low',100,'t','t','child body','QA-0001');
    INSERT INTO regressions (id,seq,task_id,mode,created_at) VALUES ('REG-0001',1,'QA-0001','manual','t');
    INSERT INTO task_dependencies (task_id,depends_on_id,created_at) VALUES ('QA-0002','QA-0001','t');
    INSERT INTO task_related (task_id,related_id,created_at) VALUES ('QA-0001','QA-0002','t');
    INSERT INTO verification_runs (id,seq,task_id,command,exit_code,created_at)
      VALUES ('VER-0001',1,'QA-0001','bun test',0,'t');
    INSERT INTO task_scope (task_id,created_at,updated_at) VALUES ('QA-0001','t','t');
    INSERT INTO task_policy (task_id,created_at,updated_at) VALUES ('QA-0001','t','t');
    INSERT INTO attempts (id,seq,task_id,started_at) VALUES ('ATT-0001',1,'QA-0001','t');
    INSERT INTO task_leases (id,seq,task_id,principal_id,lease_token_hash,acquired_at,heartbeat_at,expires_at,version_at_claim)
      VALUES ('LEASE-0001',1,'QA-0001','PRIN-0001','hash01','t','t','t',1);
    INSERT INTO reviews (id,seq,task_id,reviewer_principal_id,reviewer_actor,reviewed_commit,reviewed_diff_hash,verdict,findings,created_at)
      VALUES ('REV-0001',1,'QA-0001','PRIN-0001','a','c','d','approved','f','t');
  `);
}

// The nine tables that REFERENCE tasks(id), with the id of the row seedTaskGraph puts in each.
const CHILD_ROW_PROBES: Array<{ table: string; where: string }> = [
  { table: "regressions", where: "id='REG-0001'" },
  { table: "task_dependencies", where: "task_id='QA-0002' AND depends_on_id='QA-0001'" },
  { table: "task_related", where: "task_id='QA-0001' AND related_id='QA-0002'" },
  { table: "verification_runs", where: "id='VER-0001'" },
  { table: "task_scope", where: "task_id='QA-0001'" },
  { table: "task_policy", where: "task_id='QA-0001'" },
  { table: "attempts", where: "id='ATT-0001'" },
  { table: "task_leases", where: "id='LEASE-0001'" },
  { table: "reviews", where: "id='REV-0001'" },
];

test("phase 10: the rebuild drops the type/status CHECKs from tasks while keeping role and regression_required", () => {
  const db = getDb();
  const ddl = tableDdl(db, "tasks");
  expect(ddl).not.toContain("CHECK (status");
  expect(ddl).not.toContain("CHECK (type");
  expect(ddl).toContain("CHECK (role IN ('task','epic'))");
  expect(ddl).toContain("CHECK (regression_required IN ('true','false'))");
});

test("phase 10: task_templates loses its type CHECK, so a row with type='research' inserts fine", () => {
  const db = getDb();
  expect(tableDdl(db, "task_templates")).not.toContain("CHECK (type");
  expect(() =>
    db
      .query(
        "INSERT INTO task_templates (project,type,risk,created_at,updated_at) VALUES ('web','research','low','t','t')"
      )
      .run()
  ).not.toThrow();
  expect(tableDdl(db, "task_templates")).toContain("CHECK (regression_required IN ('true','false'))");
});

test("phase 10: a fresh 0-row database IS rebuilt but writes NO backup", () => {
  const db = getDb();
  expect(tableDdl(db, "tasks")).not.toContain("CHECK (status");
  expect(backupFilesIn(tmpHome)).toEqual([]);
});

test("phase 10: populated task_templates gets a backup even when tasks is empty, and its row survives", () => {
  const db = getDb();
  db.query(
    "INSERT INTO task_templates (project,type,risk,criteria,testplan,created_at,updated_at) VALUES ('legacy','bug','low','[\"c\"]','[\"t\"]','created','updated')"
  ).run();
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());
  reintroduceTaskTemplatesChecks(dbPath());

  const rebuilt = getDb();

  expect(backupFilesIn(tmpHome).length).toBe(1);
  expect(tableDdl(rebuilt, "task_templates")).not.toContain("CHECK (type");
  expect(rebuilt.query("SELECT * FROM task_templates").all()).toEqual([
    {
      project: "legacy",
      type: "bug",
      risk: "low",
      criteria: "[\"c\"]",
      testplan: "[\"t\"]",
      regression_required: "false",
      created_at: "created",
      updated_at: "updated",
    },
  ]);
});

test("phase 10: a completely empty legacy database rebuilds without writing a backup", () => {
  getDb();
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());
  reintroduceTaskTemplatesChecks(dbPath());

  const rebuilt = getDb();

  expect(tableDdl(rebuilt, "tasks")).not.toContain("CHECK (status");
  expect(tableDdl(rebuilt, "task_templates")).not.toContain("CHECK (type");
  expect(backupFilesIn(tmpHome)).toEqual([]);
});

test("phase 10: the rebuild takes exactly ONE valid backup, preserves every child row, keeps FKs enforced, and leaves zero FK violations", () => {
  const seeded = getDb();
  seedTaskGraph(seeded);
  const preCount = (seeded.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  expect(preCount).toBe(2);
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());

  const db = getDb();

  // Exactly ONE backup, even though both tasks and (potentially) task_templates were candidates.
  const backups = backupFilesIn(tmpHome);
  expect(backups.length).toBe(1);

  // It really is a database, and it really holds the pre-rebuild rows.
  const backupDb = new Database(path.join(tmpHome, backups[0]));
  expect((backupDb.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(preCount);
  expect(backupDb.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
  backupDb.close();

  // The CHECK is gone and no foreign key was left dangling by the drop/rename.
  expect(tableDdl(db, "tasks")).not.toContain("CHECK (status");
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);

  // Every child row survived, in all nine referencing tables.
  for (const probe of CHILD_ROW_PROBES) {
    const row = db.query(`SELECT 1 AS ok FROM ${probe.table} WHERE ${probe.where}`).get();
    expect(row).toEqual({ ok: 1 });
  }
  // ...including the parent_id self-reference.
  expect(db.query("SELECT parent_id FROM tasks WHERE id='QA-0002'").get()).toEqual({ parent_id: "QA-0001" });

  // zone/version values carried across the rebuild rather than being reset to their defaults.
  expect(db.query("SELECT zone, version FROM tasks WHERE id='QA-0001'").get()).toEqual({ zone: "team-a", version: 7 });

  // FKs are still ENFORCED afterwards: the rebuilt parent_id clause is real, not decorative.
  expect(() =>
    db.query("INSERT INTO regressions (id,seq,task_id,mode,created_at) VALUES ('REG-0002',2,'QA-9999','manual','t')").run()
  ).toThrow(/FOREIGN KEY/i);
});

test("phase 10: a second getDb() neither rebuilds again nor writes a second backup", () => {
  const seeded = getDb();
  seedTaskGraph(seeded);
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());

  getDb();
  const afterFirst = backupFilesIn(tmpHome);
  expect(afterFirst.length).toBe(1);

  __closeCachedDbForTests();
  const reopened = getDb();
  expect(backupFilesIn(tmpHome)).toEqual(afterFirst);
  expect(tableDdl(reopened, "tasks")).not.toContain("CHECK (status");
  // Same connection reused a third time: still no extra work, still one backup.
  getDb();
  expect(backupFilesIn(tmpHome)).toEqual(afterFirst);
});

test("phase 10: a failed backup ABORTS the rebuild and leaves the database untouched", () => {
  const seeded = getDb();
  seedTaskGraph(seeded);
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());

  // Make the backup impossible to write by making its DIRECTORY read-only. A second connection is
  // held open so the -wal/-shm sidecars exist before the chmod (the last close deletes them, and
  // Linux SQLite then cannot recreate them in a read-only directory). The open therefore gets all
  // the way to VACUUM INTO -- only creating the brand-new .bak entry fails. The assertion on the
  // message is what proves the failure came from the BACKUP and not from something earlier.
  const holder = new Database(dbPath());
  holder.query("SELECT COUNT(*) FROM tasks").get();
  fs.chmodSync(tmpHome, 0o555);
  try {
    expect(() => getDb()).toThrow(/\.pre-phase10-.+\.bak/);
  } finally {
    fs.chmodSync(tmpHome, 0o755);
    __closeCachedDbForTests();
    holder.close();
  }

  expect(backupFilesIn(tmpHome)).toEqual([]);
  const raw = new Database(dbPath());
  // Untouched: the CHECK the rebuild would have removed is still there, and the rows are all present.
  expect(tableDdl(raw, "tasks")).toContain("CHECK (status");
  expect((raw.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c).toBe(2);
  expect(raw.query("SELECT zone, version FROM tasks WHERE id='QA-0001'").get()).toEqual({ zone: "team-a", version: 7 });
  raw.close();
});

// A database from a version of this tool that predates priority/parent_id/role/claimed_*/zone/version
// AND still carries both dropped CHECKs -- the shape where the rebuild's column INTERSECTION does
// the most work: four canonical columns simply aren't there to copy.
function buildPrePriorityCheckedFixtureDb(file: string): void {
  const db = new Database(file);
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      seq INTEGER NOT NULL UNIQUE,
      type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
      project TEXT NOT NULL,
      status TEXT NOT NULL ${PRE_PHASE10_STATUS_CHECK},
      risk TEXT NOT NULL,
      repo TEXT NOT NULL DEFAULT '',
      branch TEXT NOT NULL DEFAULT '',
      "commit" TEXT NOT NULL DEFAULT '',
      pr TEXT NOT NULL DEFAULT '',
      linear_id TEXT NOT NULL DEFAULT '',
      github_issue TEXT NOT NULL DEFAULT '',
      regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT ''
    );
  `);
  db.query(
    `INSERT INTO tasks (id,seq,type,project,status,risk,repo,branch,"commit",pr,linear_id,github_issue,
       regression_required,created_at,updated_at,body)
     VALUES ('QA-0001',1,'regression','legacy-project','needs_regression','high','r','b','c0ffee','#9',
       'LIN-1','GH-2','true','2020-01-01T00:00:00.000Z','2021-02-03T04:05:06.000Z','legacy body')`
  ).run();
  db.close();
}

test("phase 10: a legacy fixture with both CHECKs and no priority/parent_id/role/zone/version survives the rebuild intact", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  buildPrePriorityCheckedFixtureDb(file);

  const db = getDb();

  expect(tableDdl(db, "tasks")).not.toContain("CHECK (status");
  expect(db.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(tableInfo(db, "tasks").map((c) => c.name)).toEqual([...CANONICAL_TASKS_COLUMN_ORDER]);

  // Every column the row actually HAD comes through byte-identical.
  const row = db.query("SELECT * FROM tasks WHERE id='QA-0001'").get() as Record<string, unknown>;
  expect(row).toMatchObject({
    id: "QA-0001",
    seq: 1,
    type: "regression",
    project: "legacy-project",
    status: "needs_regression",
    risk: "high",
    repo: "r",
    branch: "b",
    commit: "c0ffee",
    pr: "#9",
    linear_id: "LIN-1",
    github_issue: "GH-2",
    regression_required: "true",
    created_at: "2020-01-01T00:00:00.000Z",
    updated_at: "2021-02-03T04:05:06.000Z",
    body: "legacy body",
  });
  // Columns it never had land on the canonical defaults, and `version` is not left NULL.
  expect(row.priority).toBe(100);
  expect(row.parent_id).toBeNull();
  expect(row.role).toBe("task");
  expect(row.zone).toBe("local");
  expect(row.version).toBe(1);

  // Bumping version and reopening must never reset it -- the rebuild is already done by then.
  db.exec("UPDATE tasks SET version = 9 WHERE id='QA-0001';");
  __closeCachedDbForTests();
  const reopened = getDb();
  expect(reopened.query("SELECT version FROM tasks WHERE id='QA-0001'").get()).toEqual({ version: 9 });
});

test("phase 10: the rebuild recreates the indexes DROP TABLE tasks destroys", () => {
  const seeded = getDb();
  seedTaskGraph(seeded);
  __closeCachedDbForTests();
  reintroduceTasksChecks(dbPath());

  const db = getDb();
  const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => (r as { name: string }).name);
  expect(indexes).toContain("idx_tasks_parent");
  expect(indexes).toContain("idx_tasks_status");
  expect(indexes).toContain("idx_tasks_project");
});


// --- Papercut normalized-fingerprint dedup: fingerprint/last_seen_at backfill ------------------

test("a legacy papercuts row lacking fingerprint/last_seen_at gets both backfilled without disturbing id/occurrences, and rerunning the backfill is a no-op", () => {
  const file = dbPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });

  // Migration 001 creates `papercuts` with fingerprint/last_seen_at columns already in the DDL
  // (they were added to db.ts via ensureColumn, not to the frozen migration file), so a "legacy"
  // row here just means one written before this task -- i.e. one with NULL fingerprint/last_seen_at,
  // exactly what a pre-existing row among the real store's 190 papercuts looks like.
  const db = getDb();
  db.query(
    `INSERT INTO papercuts (id,seq,created_at,source,category,message,status,project,resolution,occurrences)
     VALUES ($id,$seq,$created_at,'human','tool-failure','legacy failure message','open','legacy-project',NULL,3)`
  ).run({ $id: "PC-9001", $seq: 9001, $created_at: "2025-01-01T00:00:00.000Z" });

  __closeCachedDbForTests();
  const reopened = getDb();
  const row = reopened
    .query("SELECT id, occurrences, fingerprint, last_seen_at, created_at FROM papercuts WHERE id='PC-9001'")
    .get() as { id: string; occurrences: number; fingerprint: string | null; last_seen_at: string | null; created_at: string };

  expect(row.id).toBe("PC-9001");
  expect(row.occurrences).toBe(3);
  expect(row.fingerprint).not.toBeNull();
  expect(row.fingerprint).toHaveLength(16);
  expect(row.last_seen_at).toBe(row.created_at);

  const backfilledFingerprint = row.fingerprint;

  // Rerunning the backfill (via another close+reopen) must be a no-op: same fingerprint, same
  // last_seen_at, same occurrences -- fingerprint IS NULL is already false for this row.
  __closeCachedDbForTests();
  const reopenedAgain = getDb();
  const rowAgain = reopenedAgain
    .query("SELECT occurrences, fingerprint, last_seen_at FROM papercuts WHERE id='PC-9001'")
    .get() as { occurrences: number; fingerprint: string | null; last_seen_at: string | null };
  expect(rowAgain.occurrences).toBe(3);
  expect(rowAgain.fingerprint).toBe(backfilledFingerprint);
  expect(rowAgain.last_seen_at).toBe(row.last_seen_at);
});

test("idx_papercuts_fingerprint index exists after ensureIndexes", () => {
  const db = getDb();
  const indexes = db
    .query("SELECT name FROM sqlite_master WHERE type='index'")
    .all()
    .map((r) => (r as { name: string }).name);
  expect(indexes).toContain("idx_papercuts_fingerprint");
});

// --- Migration 011: events.jsonl export watermark table ---------------------------------------

test("a fresh database has an empty events_jsonl_export table with the single-row CHECK(id=1) constraint", () => {
  const db = getDb();
  const columns = tableInfo(db, "events_jsonl_export").map((c) => c.name);
  expect(columns).toEqual(["id", "last_event_id", "file_size"]);
  expect(db.query("SELECT * FROM events_jsonl_export").all()).toEqual([]);

  db.query("INSERT INTO events_jsonl_export (id, last_event_id, file_size) VALUES (1, 0, 0)").run();
  expect(() =>
    db.query("INSERT INTO events_jsonl_export (id, last_event_id, file_size) VALUES (2, 0, 0)").run()
  ).toThrow(/CHECK/i);
});

// --- Migration 012: GitHub Issues sync ------------------------------------------------------

test("migration 012 applies on a database already at version 11 and keeps existing profile rows", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-db-m11-"));
  try {
    for (const f of fs.readdirSync(REAL_MIGRATIONS_DIR)) {
      if (Number(f.slice(0, 3)) <= 11) fs.copyFileSync(path.join(REAL_MIGRATIONS_DIR, f), path.join(dir, f));
    }
    const raw = new Database(":memory:");
    applyMigrations(raw, dir);
    raw.query("INSERT INTO project_profiles (project,repo,branch,test_cmd,typecheck_cmd,build_cmd,default_risk,created_at,updated_at) VALUES ('p','r','b','','','','','t','t')").run();
    applyMigrations(raw, REAL_MIGRATIONS_DIR);
    expect(schemaMigrationsRows(raw).some((row) => row.version === 12)).toBe(true);
    const row = raw.query("SELECT repo, github_repo, github_since, github_cursor FROM project_profiles WHERE project='p'").get() as Record<string, unknown>;
    expect(row).toEqual({ repo: "r", github_repo: null, github_since: null, github_cursor: null });
    expect(() =>
      raw.query("INSERT INTO github_sync (task_id,issue,title_l,title_r,body_l,body_r,status_l,state_r,comments_through,synced_at) VALUES ('T','o/r#1','','','','','s','bogus','','')").run()
    ).toThrow(/CHECK/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// --- events.zone ---------------------------------------------------------------

test("a database without events.zone gains it and backfills it from the current zone of each event's live task", () => {
  const db = getDb();
  db.query(
    `INSERT INTO tasks (id, seq, type, project, status, risk, created_at, updated_at, body, zone)
     VALUES ('QA-0001', 1, 'bug', 'p', 'backlog', 'low', 't', 't', '', 'finance')`
  ).run();
  db.query("INSERT INTO events (at, command, task_id, detail) VALUES ('t', 'a', 'QA-0001', '{}'), ('t', 'b', 'QA-9999', '{}'), ('t', 'c', NULL, '{}')").run();
  // Rewind to a database that predates events.zone.
  db.exec("ALTER TABLE events DROP COLUMN zone");
  __closeCachedDbForTests();

  const reopened = getDb();
  const zones = reopened.query("SELECT command, zone FROM events ORDER BY id").all() as Array<{ command: string; zone: string | null }>;
  expect(zones).toEqual([
    { command: "a", zone: "finance" },
    { command: "b", zone: null }, // task already deleted: stays wildcard-visible only
    { command: "c", zone: null },
  ]);
});

test("events.zone backfill never overwrites a zone that was already pinned", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, zone TEXT); CREATE TABLE events (id INTEGER PRIMARY KEY, task_id TEXT, zone TEXT);");
  db.exec("INSERT INTO tasks VALUES ('QA-0001','local'); INSERT INTO events (task_id, zone) VALUES ('QA-0001', 'finance'), ('QA-0001', NULL)");
  backfillEventZones(db);
  expect(db.query("SELECT zone FROM events ORDER BY id").all()).toEqual([{ zone: "finance" }, { zone: "local" }]);
  db.close();
});
