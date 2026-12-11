import { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computePapercutFingerprint } from "./papercut-fingerprint";
import { dbPath, workspaceRoot } from "./paths";

// idx_tasks_project speeds up the equality filters used by queryTasks/taskSummaries/computeStats
// and searchTasks' optional `AND project=$project` clause (all `project=$project`, never a LIKE
// pattern).
//
// FTS5 was considered for body/project search (store.ts's searchTasks does a leading-wildcard
// `LIKE '%term%'`, which idx_tasks_project can't help with) but deliberately skipped for now: at
// this project's scale (a single team's task backlog, not a multi-tenant corpus) a full table scan
// over `tasks` is fast, and an FTS5 shadow table would add a second table to keep in sync on every
// insert/update — schema migration risk and write-path complexity — for a search box that isn't a
// measured bottleneck. Revisit if `tasks` grows large enough for LIKE scans to show up in profiling.

// Directory of numbered SQL migration files (see src/core/migrations/001_initial.sql). Migration
// 001 is a verbatim snapshot of the old `SCHEMA` constant this module used to rerun idempotently
// on every open (see docs/architecture/agent-work-ledger-plan.md Section 2/6/8 for the framework
// this replaces it with).
const MIGRATIONS_DIR = path.join(import.meta.dir, "migrations");

type MigrationFile = { version: number; name: string; sql: string; checksum: string };

function computeChecksum(content: string): string {
  return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

// Migration filenames are `NNN_name.sql`; version is the numeric prefix, applied in ascending
// order. Loaded fresh on every call (not cached at module scope) so tests can point at a
// throwaway migrations directory without module-cache staleness.
function loadMigrationFiles(migrationsDir: string): MigrationFile[] {
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  return files.map((file) => {
    const match = /^(\d+)_(.+)\.sql$/.exec(file);
    if (!match) {
      throw new Error(`Migration filename "${file}" does not match the required NNN_name.sql pattern.`);
    }
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    return { version: Number(match[1]), name: match[2], sql, checksum: computeChecksum(sql) };
  });
}

function ensureMigrationsTable(db: Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  );`);
}

// Applies every migration in migrationsDir whose version isn't yet recorded in
// schema_migrations, in ascending order, each inside its own transaction (bun:sqlite's
// db.transaction() wraps in BEGIN/COMMIT and auto-ROLLBACKs on throw, so a failing migration's
// DDL and its schema_migrations row either both land or neither does).
//
// Legacy-DB compatibility: migration 001's SQL is pure `CREATE TABLE IF NOT EXISTS`, so
// running it against a database that already has these tables (from the pre-migration-framework
// SCHEMA-rerun approach) is a harmless no-op — no duplicate-table/duplicate-column errors, no
// data loss. This lets a legacy DB's first open under the migration framework backfill its
// schema_migrations ledger through the exact same code path as a fresh DB, with no special-cased
// detection logic needed. Any future migration that needs to ALTER an existing table should route
// through ensureColumn()/ensureColumns() (see below) rather than a raw ALTER TABLE, so it inherits
// the duplicate-column guard when it, too, runs against already-migrated legacy data.
// `AND zone IS NULL`: a concurrent opener may already have pinned a zone (at delete time) between
// this opener's column check and this write; never overwrite it.
export function backfillEventZones(db: Database): void {
  db.exec("UPDATE events SET zone = (SELECT t.zone FROM tasks t WHERE t.id = events.task_id) WHERE task_id IS NOT NULL AND zone IS NULL");
}

export function applyMigrations(db: Database, migrationsDir: string = MIGRATIONS_DIR): void {
  ensureMigrationsTable(db);
  const migrations = loadMigrationFiles(migrationsDir);
  for (const migration of migrations) {
    const checkApplied = (): boolean => {
      const applied = db.query("SELECT checksum FROM schema_migrations WHERE version=?").get(migration.version) as { checksum: string } | null;
      if (!applied) return false;
      if (applied.checksum !== migration.checksum) {
        throw new Error(`Migration ${migration.version} (${migration.name}) has changed on disk since it was applied: recorded checksum ${applied.checksum}, current checksum ${migration.checksum}. Applied migration files must never be edited — add a new migration instead.`);
      }
      return true;
    };
    if (checkApplied()) continue;
    const applyOne = db.transaction(() => {
      if (checkApplied()) return;
      db.exec(migration.sql);
      db.query(
        "INSERT INTO schema_migrations (version, name, checksum, applied_at) VALUES ($version, $name, $checksum, $applied_at)"
      ).run({
        $version: migration.version,
        $name: migration.name,
        $checksum: migration.checksum,
        $applied_at: new Date().toISOString(),
      });
    });
    applyOne.immediate();
  }
}

// CREATE INDEX IF NOT EXISTS statements, run unconditionally on every getDb() call rather than
// tracked as a versioned migration. Unlike table creation (which only needs to happen once, now
// tracked in schema_migrations), an index is cheap and always safe to rerun -- this mirrors
// exactly how the old SCHEMA constant worked before the migration framework existed (see
// migrations/001_initial.sql's header comment).
//
// idx_tasks_parent USED to live in ensureColumns() (it must only run once parent_id is guaranteed
// to exist). Phase 10 moved it here: `DROP TABLE tasks` inside the one-time CHECK-dropping rebuild
// (dropLegacyTypeStatusChecks below) also drops every index ON tasks, and that rebuild runs AFTER
// ensureColumns -- so an idx_tasks_parent created there would be silently destroyed and never
// recreated. The original "must run after parent_id exists" reason still holds here, because
// openConnection calls ensureColumns before ensureIndexes.
function ensureIndexes(db: Database): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
    CREATE INDEX IF NOT EXISTS idx_tasks_project ON tasks(project);
    CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
    CREATE INDEX IF NOT EXISTS idx_regressions_task ON regressions(task_id);
    CREATE INDEX IF NOT EXISTS idx_events_task ON events(task_id);
    CREATE INDEX IF NOT EXISTS idx_papercuts_status ON papercuts(status);
    CREATE INDEX IF NOT EXISTS idx_papercuts_fingerprint ON papercuts(fingerprint);
    CREATE INDEX IF NOT EXISTS idx_task_dependencies_task ON task_dependencies(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_dependencies_depends_on ON task_dependencies(depends_on_id);
    CREATE INDEX IF NOT EXISTS idx_verification_runs_task ON verification_runs(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_related_task ON task_related(task_id);
    CREATE INDEX IF NOT EXISTS idx_task_related_related ON task_related(related_id);
    CREATE INDEX IF NOT EXISTS idx_attempts_task ON attempts(task_id);
    CREATE INDEX IF NOT EXISTS idx_principal_tokens_prefix ON principal_tokens(token_prefix);
    CREATE INDEX IF NOT EXISTS idx_principal_tokens_principal ON principal_tokens(principal_id);
    -- Migration 010 also creates these; re-created here (IF NOT EXISTS, same idx_tasks_parent
    -- precedent above) because dropLegacyTypeStatusChecks' table rebuild DROPs the tasks table
    -- (destroying every index on it) on any database that still carries the legacy CHECK, and that
    -- rebuild can run on opens AFTER migration 010 already applied once (schema_migrations never
    -- reruns it).
    CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_legacy_id ON tasks(legacy_id) WHERE legacy_id IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_project_prefix ON project_profiles(prefix) WHERE prefix IS NOT NULL;
  `);
}

// Adds columns to `tasks` that legacy databases predate, since CREATE TABLE IF NOT EXISTS in
// migration 001 is a no-op on existing tables and never adds columns. Idempotent and safe to run on
// every getDb() call: PRAGMA table_info tells us what's already there, and the ALTERs themselves are
// wrapped in try/catch ignoring "duplicate column" so a concurrent first-open race between two
// processes can't crash either of them. idx_tasks_parent used to be created at the end of this
// function; Phase 10 moved it into ensureIndexes() because the CHECK-dropping table rebuild that
// runs between the two would destroy an index created here (see ensureIndexes' comment).
function ensureColumns(db: Database): void {
  const columns = db.query("PRAGMA table_info(tasks)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((c) => c.name));

  if (!names.has("parent_id")) {
    try {
      db.exec("ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id);");
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  if (!names.has("role")) {
    try {
      db.exec(
        "ALTER TABLE tasks ADD COLUMN role TEXT NOT NULL DEFAULT 'task' CHECK (role IN ('task','epic'));"
      );
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  if (!names.has("claimed_by")) {
    try {
      db.exec("ALTER TABLE tasks ADD COLUMN claimed_by TEXT;");
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  if (!names.has("claimed_until")) {
    try {
      db.exec("ALTER TABLE tasks ADD COLUMN claimed_until TEXT;");
    } catch (err) {
      if (!isDuplicateColumnError(err)) throw err;
    }
  }

  // QA-0059 (independent-review gate): `actor` on events/verification_runs predates these two
  // columns on any database created before this feature, so legacy DBs need the same
  // ALTER-TABLE-if-missing dance as the tasks columns above. Both are nullable with no default --
  // rows written before this migration legitimately have no recorded actor, and the
  // independent-review check (src/core/store.ts) already treats a missing actor as "cannot verify"
  // rather than crashing or coercing it to some sentinel value.
  ensureColumn(db, "events", "actor", "ALTER TABLE events ADD COLUMN actor TEXT;");

  ensureColumn(db, "verification_runs", "actor", "ALTER TABLE verification_runs ADD COLUMN actor TEXT;");

  // Phase 3 (docs/architecture/agent-work-ledger-plan.md Section 6): task placement zone, gated
  // against a principal token's `zones` allow-list (see src/core/context.ts). Deliberately NOT
  // added to TaskRow/rowToTask/TaskData/renderTaskMarkdown -- the markdown projection format is
  // unchanged by this phase; only next.ts's claim path reads this column (via taskZoneOrNull).
  ensureColumn(db, "tasks", "zone", "ALTER TABLE tasks ADD COLUMN zone TEXT NOT NULL DEFAULT 'local';");

  // events.zone: the placement zone of an event's task, written at event time (insertEvent) so
  // GET /api/v1/events can still show a deleted task's history to the zone that owned it. NULL means
  // no recoverable zone (task-less event, or its task was deleted before this column existed): only
  // wildcard principals see it. An ALTER on an existing table, so ensureColumn() rather than a
  // migration file (same precedent as every column above, and it keeps fresh and legacy column order
  // identical). Backfilled exactly once, on the open that adds the column, from each live task's zone.
  const eventsHadZone = (db.query("PRAGMA table_info(events)").all() as Array<{ name: string }>).some((c) => c.name === "zone");
  ensureColumn(db, "events", "zone", "ALTER TABLE events ADD COLUMN zone TEXT;");
  if (!eventsHadZone) {
    backfillEventZones(db);
  }

  // Phase 4 (docs/architecture/agent-work-ledger-plan.md Section 9): optimistic-concurrency
  // token. Every write to a tasks row bumps this by 1; updateTask() additionally CASes on it
  // (VersionConflictError on a stale expected version), see src/core/store.ts. This is an ALTER
  // on an existing table, so it routes through ensureColumn() like every column above -- it is
  // NOT a new migration file, since migrations 001/002 are checksum-frozen and must never change.
  ensureColumn(db, "tasks", "version", "ALTER TABLE tasks ADD COLUMN version INTEGER NOT NULL DEFAULT 1;");

  // Migration 010's alias layer (tasks.legacy_id). Also routed through ensureColumn() -- NOT relying
  // on migration 010 alone -- because a database whose schema_migrations already recorded version 10
  // (this getDb() call isn't the connection's first) but whose `tasks` table was later dropped and
  // rebuilt without the column (e.g. test/db.test.ts's legacy-fixture simulation, or a real restore
  // from an old backup file) would otherwise never get it back: applyMigrations() only reruns a
  // migration whose version ISN'T yet in schema_migrations, and this column's presence and that
  // ledger row can drift apart. Same idempotent-ALTER precedent as every column above.
  ensureColumn(db, "tasks", "legacy_id", "ALTER TABLE tasks ADD COLUMN legacy_id TEXT;");

  // Phase 9 (docs/architecture/agent-work-ledger-plan.md Section 9): generalized completion policy.
  // `task_policy` already exists (migrations/001_initial.sql) carrying the single Phase 8 flag
  // `require_independent_reviewer`, so these six are ALTERs on an EXISTING table -> ensureColumn(),
  // NOT a new migration file (migrations 001-005 are checksum-frozen and must never be edited).
  // Same precedent as `tasks.zone` (Phase 3) and `tasks.version` (Phase 4) above.
  //
  // `DEFAULT 'false'` for every column IS the documented LEGACY policy (see LEGACY_POLICY in
  // src/core/policy.ts): any `task_policy` row written before this phase keeps today's exact lenient
  // behavior, with every gate a stderr warning and nothing blocking. test/core/db.test.ts's T-M4
  // consistency test asserts these defaults and LEGACY_POLICY's fields never diverge.
  //
  // Storage is TEXT 'true'/'false' to match the pre-existing `require_independent_reviewer` column
  // and `tasks.regression_required` -- deliberately NOT a second boolean encoding in this schema.
  // `allow_auto_merge` is intentionally NOT created here: deferred until a real consumer exists (it
  // is then one more ensureColumn call), per the Phase 9 user decision.
  for (const col of [
    "require_fresh_verification",
    "enforce_scope",
    "enforce_repo_binding",
    "require_clean_worktree",
    "require_verification_success",
    "require_human_approval",
  ]) {
    ensureColumn(
      db,
      "task_policy",
      col,
      `ALTER TABLE task_policy ADD COLUMN ${col} TEXT NOT NULL DEFAULT 'false' CHECK (${col} IN ('true','false'));`
    );
  }

  // Papercut fingerprint dedup: added on this task, see backfillPapercutFingerprints() above for
  // why these are ensureColumn() ALTERs rather than a new migration file. Backfill runs
  // immediately after so every pre-existing row (and any legacy row with no fingerprint yet) gets
  // one computed from its own command/message without changing id/seq/occurrences/created_at, and
  // is idempotent since the backfill only ever targets `fingerprint IS NULL`.
  ensureColumn(db, "papercuts", "fingerprint", "ALTER TABLE papercuts ADD COLUMN fingerprint TEXT;");
  ensureColumn(db, "papercuts", "last_seen_at", "ALTER TABLE papercuts ADD COLUMN last_seen_at TEXT;");
  backfillPapercutFingerprints(db);
}

// Shared "add this column if a legacy table predates it" helper, factored out of the ad-hoc
// per-column blocks above so QA-0059's two new columns (on tables other than `tasks`) don't have to
// duplicate the PRAGMA-table_info + try/catch-duplicate-column dance a third and fourth time.
function ensureColumn(db: Database, table: string, column: string, alterSql: string): void {
  const columns = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  if (columns.some((c) => c.name === column)) return;
  try {
    db.exec(alterSql);
  } catch (err) {
    if (!isDuplicateColumnError(err)) throw err;
  }
}

function isDuplicateColumnError(err: unknown): boolean {
  return err instanceof Error && /duplicate column/i.test(err.message);
}

// Papercut normalized-fingerprint dedup (see src/core/papercut-fingerprint.ts): a hook-captured
// failure whose message embeds a varying absolute path, pid, temp path, timestamp, hash, or
// line:col/port number previously created a NEW papercut row every time because dedup matched on
// the raw `message` text. `fingerprint` is a stable hash of the normalized command+message, and
// `last_seen_at` tracks the most recent occurrence for `papercut list`/`digest` (see
// src/core/store.ts createPapercut). Both are ALTERs on the existing `papercuts` table (migration
// 001), so -- same precedent as `tasks.zone`/`tasks.version` above -- they go through
// ensureColumn(), never a new migration file.
function backfillPapercutFingerprints(db: Database): void {
  const rows = db
    .query("SELECT id, command, message FROM papercuts WHERE fingerprint IS NULL")
    .all() as Array<{ id: string; command: string | null; message: string }>;
  for (const row of rows) {
    const fingerprint = computePapercutFingerprint({ command: row.command ?? undefined, message: row.message });
    db.query(
      "UPDATE papercuts SET fingerprint = $fingerprint, last_seen_at = COALESCE(last_seen_at, created_at) WHERE id = $id"
    ).run({ $fingerprint: fingerprint, $id: row.id });
  }
}

// ---------------------------------------------------------------------------------------------
// Durable per-prefix id counters (id_counters, migration 008). See that migration's header for
// why this replaced the MAX(seq)-over-surviving-rows allocation pattern.
//
// Seeding never trusts the live table alone: a row can be gone (deleteTaskRows) while the id it
// carried is still remembered by the append-only `events` ledger (deleteTask/deleteProject
// deliberately never touch `events` -- see deleteTaskRows' own comment in store.ts) or, for QA/AT/
// REV, by the outbox (maxSeqFromOutbox below, scanning the same `outbox` table the old removed
// per-id `outboxHasAggregate` walk used to probe one id at a time: `aiqa outbox prune` can retire
// outbox rows, but `events` alone still covers that case). The counter is seeded ONCE, the first
// time a prefix is used after this migration lands or after a fresh install; from then on the
// durable row itself is the source of truth and this scan never runs again for that prefix.
// ---------------------------------------------------------------------------------------------

// Highest numeric suffix among events.task_id values that start with `${prefix}-` -- used only to
// seed the QA counter, since a task event's task_id column literally IS the QA id (unlike AT/REV/
// REG/VR/LEASE ids, which are child records named inside a task event's JSON `detail`, not in the
// task_id column of their own row).
function maxSeqFromEventsTaskIdColumn(db: Database, prefix: string): number {
  const rows = db.query("SELECT task_id FROM events WHERE task_id LIKE ?").all(`${prefix}-%`) as Array<{
    task_id: string | null;
  }>;
  let max = 0;
  for (const row of rows) {
    const n = row.task_id ? extractSeqSuffix(row.task_id, prefix) : null;
    if (n !== null && n > max) max = n;
  }
  return max;
}

// Highest numeric suffix among every events.detail[field] value that starts with `${prefix}-`,
// across ALL commands (not filtered by command name): AT/REV/REG/VR/LEASE ids are always recorded
// under the same detail field name regardless of which command wrote the event (e.g. every lease
// event -- lease.claim, lease.release, lease.abandon, lease.reclaim -- carries detail.lease_id), so
// filtering by command would need to be kept in sync with every future command that reuses the
// field and would silently under-seed if one were missed.
function maxSeqFromEventsDetail(db: Database, field: string, prefix: string): number {
  const rows = db.query("SELECT detail FROM events").all() as Array<{ detail: string }>;
  let max = 0;
  for (const row of rows) {
    let detail: Record<string, unknown>;
    try {
      detail = JSON.parse(row.detail);
    } catch {
      continue;
    }
    const value = detail[field];
    const n = typeof value === "string" ? extractSeqSuffix(value, prefix) : null;
    if (n !== null && n > max) max = n;
  }
  return max;
}

// Highest numeric suffix among outbox.aggregate_id values for `aggregateType`, matching the exact
// probe the old `outboxHasAggregate` walk used to perform one id at a time.
function maxSeqFromOutbox(db: Database, aggregateType: string, prefix: string): number {
  const rows = db.query("SELECT aggregate_id FROM outbox WHERE aggregate_type=?").all(aggregateType) as Array<{
    aggregate_id: string;
  }>;
  let max = 0;
  for (const row of rows) {
    const n = extractSeqSuffix(row.aggregate_id, prefix);
    if (n !== null && n > max) max = n;
  }
  return max;
}

function extractSeqSuffix(id: string, prefix: string): number | null {
  if (!id.startsWith(`${prefix}-`)) return null;
  const n = parseInt(id.slice(prefix.length + 1), 10);
  return Number.isSafeInteger(n) ? n : null;
}

// Highest number any task's legacy alias holds under `prefix`: aliases are not canonical ids, so the
// live-table scans below miss them, yet a canonical id minted at an alias's number would shadow it.
function maxLegacyAliasSeq(db: Database, prefix: string): number {
  const rows = db.query("SELECT legacy_id FROM tasks WHERE legacy_id LIKE ?").all(`${prefix}-%`) as Array<{ legacy_id: string }>;
  return Math.max(0, ...rows.map((r) => extractSeqSuffix(r.legacy_id, prefix) ?? 0));
}

// The one seeding function every call site below uses: MAX(seq) over the prefix's own live table,
// unioned with whatever the events ledger (and, for QA/AT/REV, the outbox) still remembers. Taking
// the greatest of all sources is what makes "never seed from the live table alone" hold even when
// the live table is empty (freshly deleted) but the ledgers are not.
function seedFromAllSources(liveTableMax: number, ...ledgerMaxes: number[]): number {
  return Math.max(liveTableMax, ...ledgerMaxes);
}

// Reads the current value and advances it by one, seeding a first-use row via `seed()` if this
// prefix has never been allocated from before. Must be called from inside the caller's own
// transaction (every call site already runs inside allocateWithRetry's or an equivalent immediate
// transaction) -- there is no separate locking here because SQLite's single-writer transaction
// already serializes this read-then-write against every other writer.
export function nextSeq(db: Database, prefix: string, seed: () => number): number {
  let row = db.query("SELECT next_seq FROM id_counters WHERE prefix=?").get(prefix) as
    | { next_seq: number }
    | null;
  if (row === null) {
    const initial = seed() + 1;
    db.query("INSERT INTO id_counters (prefix, next_seq) VALUES ($prefix,$next_seq)").run({
      $prefix: prefix,
      $next_seq: initial,
    });
    row = { next_seq: initial };
  }
  db.query("UPDATE id_counters SET next_seq = next_seq + 1 WHERE prefix=?").run(prefix);
  return row.next_seq;
}

// Raises a prefix's floor to at least `atLeast + 1`, seeding the row if it doesn't exist yet, and
// otherwise only ever raising it (never lowering) -- the one write migrateFromMarkdown({force})
// needs after it re-imports tasks/regressions with their ORIGINAL ids (seqOf(id), not a freshly
// allocated one): the counter must never again hand out an id at or below the highest id that was
// just re-imported.
export function raiseIdCounterFloor(db: Database, prefix: string, atLeast: number): void {
  const floor = atLeast + 1;
  const row = db.query("SELECT next_seq FROM id_counters WHERE prefix=?").get(prefix) as
    | { next_seq: number }
    | null;
  if (row === null) {
    db.query("INSERT INTO id_counters (prefix, next_seq) VALUES ($prefix,$next_seq)").run({
      $prefix: prefix,
      $next_seq: floor,
    });
  } else if (row.next_seq < floor) {
    // FIX: the WHERE clause must bind $prefix, not a bare `?` -- bun:sqlite does not implicitly
    // match a positional placeholder against an object of named bindings, so a `?` here silently
    // matched zero rows and this UPDATE was a no-op for every existing counter row (masked until
    // now because every prior test scenario also satisfied `row.next_seq >= floor`, so this branch
    // never actually needed to write).
    db.query("UPDATE id_counters SET next_seq=$next_seq WHERE prefix=$prefix").run({ $next_seq: floor, $prefix: prefix });
  }
}

// Per-prefix seed functions, exported so store.ts/reviews.ts/leases.ts can pass them to nextSeq()
// without duplicating the "which sources feed this prefix" knowledge at every call site.
export function seedQaCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM tasks").get() as { m: number };
  return seedFromAllSources(m, maxSeqFromEventsTaskIdColumn(db, "QA"), maxSeqFromOutbox(db, "task", "QA"), maxLegacyAliasSeq(db, "QA"));
}

// Same seeding job as seedQaCounter, generalized to any per-project task-id prefix (migration 009).
// Unlike seedQaCounter, this can't read tasks.seq (that column is now a separate globally-unique
// row-ordering counter, decoupled from a task's own id numbering once more than one prefix exists
// -- see store.ts's allocateTaskId) -- it instead scans `tasks.id` for the highest numeric suffix
// under this exact prefix, which is what the prefix's id_counters row must be seeded from on first
// use.
export function seedPrefixCounter(db: Database, prefix: string): number {
  const rows = db.query("SELECT id FROM tasks WHERE id LIKE ?").all(`${prefix}-%`) as Array<{ id: string }>;
  let max = 0;
  for (const row of rows) {
    const n = extractSeqSuffix(row.id, prefix);
    if (n !== null && n > max) max = n;
  }
  return seedFromAllSources(max, maxSeqFromEventsTaskIdColumn(db, prefix), maxSeqFromOutbox(db, "task", prefix), maxLegacyAliasSeq(db, prefix));
}

export function seedAttemptCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM attempts").get() as { m: number };
  return seedFromAllSources(
    m,
    maxSeqFromEventsDetail(db, "attempt_id", "AT"),
    maxSeqFromOutbox(db, "attempt", "AT")
  );
}

export function seedReviewCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM reviews").get() as { m: number };
  return seedFromAllSources(
    m,
    maxSeqFromEventsDetail(db, "review_id", "REV"),
    maxSeqFromOutbox(db, "review", "REV")
  );
}

export function seedRegressionCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM regressions").get() as { m: number };
  return seedFromAllSources(m, maxSeqFromEventsDetail(db, "reg_id", "REG"));
}

export function seedVerificationRunCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM verification_runs").get() as { m: number };
  return seedFromAllSources(m, maxSeqFromEventsDetail(db, "vr_id", "VR"));
}

export function seedLeaseCounter(db: Database): number {
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM task_leases").get() as { m: number };
  return seedFromAllSources(m, maxSeqFromEventsDetail(db, "lease_id", "LEASE"));
}

// ---------------------------------------------------------------------------------------------
// Phase 10 (docs/architecture/agent-work-ledger-plan.md): the one-time rebuild that DROPS the
// `tasks.type`, `tasks.status` and `task_templates.type` CHECK constraints.
//
// Why a rebuild at all: those three CHECKs hardcode the pre-Phase-10 vocabulary
// (type IN ('bug','feature','regression') and the single 10-status pipeline). Phase 10 widens the
// task-kind vocabulary to 11 kinds and gives each kind its OWN status pipeline
// (src/core/workflow.ts), so a hardcoded enum in the schema is now actively wrong. SQLite has no
// `ALTER TABLE ... DROP CONSTRAINT` -- the ONLY way to remove a CHECK is to rebuild the table.
//
// Why the replacement lives in the application, not the schema: the legal status set now depends on
// the ROW's own `type` (a `verifying` status is legal for an `operations` task and illegal for a
// `bug`), which is a cross-column, table-driven rule that a static CHECK cannot express. The
// enforcement moves to src/core/store.ts's four write paths (createTask / updateTask /
// importFromMarkdown / migrateFromMarkdown). Dropping the CHECK without that app-level validation
// would be a silent-corruption hole, which is why both halves ship in the same commit.
//
// Why THIS recipe (SQLite's documented 12-step table rebuild, with foreign_keys turned OFF around
// a single transaction) and NOT the seemingly-tidier
// `BEGIN; PRAGMA defer_foreign_keys=ON; create; copy; drop; rename; COMMIT`:
// that recipe is BROKEN here and fails at COMMIT with "FOREIGN KEY constraint failed".
// `defer_foreign_keys` is a violation COUNTER, not a commit-time re-check. `DROP TABLE tasks`
// implicitly deletes the parent rows out from under the NINE tables that REFERENCE tasks(id),
// which increments that counter once per orphaned child; the copy into the new table happened
// BEFORE the drop, and `ALTER TABLE ... RENAME TO tasks` never decrements the counter. So the
// counter is still non-zero at COMMIT and SQLite refuses. Turning foreign_keys OFF for the
// duration (legal and per-connection) is the documented way, and we verify the result explicitly
// with `PRAGMA foreign_key_check` afterwards instead of trusting it.
//
// The canonical `tasks` shape below is migration 001's DDL plus every ensureColumns() ALTER,
// MINUS the two dropped CHECKs. The `role` and `regression_required` CHECKs are deliberately KEPT
// (they encode closed two-value sets that Phase 10 does not widen). `parent_id` references
// `tasks(id)` -- the FINAL table name, not `tasks_new`: SQLite rewrites nothing inside a
// self-reference across the RENAME, so naming the target name up front is what leaves the rebuilt
// table with an intact `REFERENCES tasks(id)` clause.
const CANONICAL_TASKS_COLUMNS = [
  "id", "seq", "type", "project", "status", "risk", "priority", "repo", "branch", "commit",
  "pr", "linear_id", "github_issue", "regression_required", "created_at", "updated_at", "body",
  "parent_id", "role", "claimed_by", "claimed_until", "zone", "version", "legacy_id",
] as const;

const CANONICAL_TASKS_DDL = `CREATE TABLE tasks_new (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  type TEXT NOT NULL,
  project TEXT NOT NULL,
  status TEXT NOT NULL,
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
  version INTEGER NOT NULL DEFAULT 1,
  legacy_id TEXT
);`;

// `task_templates` gets the same treatment for the same reason (its `type` CHECK hardcodes the old
// three kinds, and `aiqa template set --type research` must work). Nothing REFERENCES
// task_templates and its primary key is (project,type,risk), so there is no FK hazard here at all
// -- but it goes through the identical probe/re-probe/intersection machinery rather than a
// hand-rolled second path. Its `regression_required` CHECK is KEPT.
const CANONICAL_TASK_TEMPLATES_COLUMNS = [
  "project", "type", "risk", "criteria", "testplan", "regression_required", "created_at", "updated_at",
] as const;

const CANONICAL_TASK_TEMPLATES_DDL = `CREATE TABLE task_templates_new (
  project TEXT NOT NULL,
  type TEXT NOT NULL,
  risk TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  testplan TEXT NOT NULL DEFAULT '[]',
  regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, type, risk)
);`;

type RebuildTarget = { table: string; canonicalColumns: readonly string[]; createSql: string };

const REBUILD_TARGETS: readonly RebuildTarget[] = [
  { table: "tasks", canonicalColumns: CANONICAL_TASKS_COLUMNS, createSql: CANONICAL_TASKS_DDL },
  {
    table: "task_templates",
    canonicalColumns: CANONICAL_TASK_TEMPLATES_COLUMNS,
    createSql: CANONICAL_TASK_TEMPLATES_DDL,
  },
];

function tableDdl(db: Database, table: string): string {
  const row = db
    .query("SELECT sql FROM sqlite_master WHERE type='table' AND name=$name")
    .get({ $name: table }) as { sql: string | null } | null;
  return row?.sql ?? "";
}

// The idempotence probe. SQLite exposes no structured view of CHECK constraints -- `PRAGMA
// table_info` reports columns only -- so the stored CREATE TABLE text in sqlite_master is the only
// thing there is to inspect. Matching on `CHECK (status` / `CHECK (type` is precise enough here:
// those are the exact two constraint prefixes migration 001 (and every legacy shape of these
// tables) wrote, and the CHECKs we KEEP are on `role` and `regression_required`, which cannot
// match either pattern.
function hasDroppedCheck(ddl: string): boolean {
  return /CHECK\s*\(\s*status\b/i.test(ddl) || /CHECK\s*\(\s*type\b/i.test(ddl);
}

// Milliseconds AND pid are in the filename on purpose: two processes opening the same untouched
// database in the same second must not compute the same backup path and then hard-throw on the
// "refuse to overwrite" guard below, turning a one-time migration into a crash loop.
function backupPathFor(dbFile: string): string {
  const now = new Date();
  const stamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15); // YYYYMMDDTHHMMSS
  const ms = String(now.getUTCMilliseconds()).padStart(3, "0");
  return `${dbFile}.pre-phase10-${stamp}-${ms}-${process.pid}.bak`;
}

// Steps 5-8 of the rebuild, run INSIDE the caller's transaction.
function rebuildTable(db: Database, target: RebuildTarget): void {
  const existing = (db.query(`PRAGMA table_info(${target.table})`).all() as Array<{ name: string }>).map(
    (c) => c.name
  );
  const canonical = new Set(target.canonicalColumns);

  // The data-loss tripwire. The copy below is an INTERSECTION of what's on disk with the canonical
  // list, so a column present on disk but absent from the canonical list would be silently dropped
  // by the rebuild. Someone adding a column via ensureColumn() without also adding it to the
  // canonical list above must find out by a hard failure on the next open, not by discovering the
  // column's data is gone.
  const unknown = existing.filter((c) => !canonical.has(c));
  if (unknown.length > 0) {
    throw new Error(
      `Refusing to rebuild ${target.table}: column(s) ${unknown.join(", ")} exist on disk but are not in ` +
        `db.ts's canonical ${target.table} shape. Add them to CANONICAL_${target.table.toUpperCase()}_COLUMNS ` +
        `and its CREATE TABLE text before this rebuild can run, or the rebuild would drop their data.`
    );
  }

  // Canonical order, filtered to what actually exists. On a legacy database that predates
  // e.g. `priority`, the missing column simply isn't copied and the new table's DEFAULT applies;
  // on any database that HAS zone/version, this is what carries their real values across.
  const copied = target.canonicalColumns.filter((c) => existing.includes(c));
  const columnList = copied.map((c) => `"${c}"`).join(",");

  db.exec(target.createSql);
  db.exec(`INSERT INTO ${target.table}_new (${columnList}) SELECT ${columnList} FROM ${target.table};`);
  db.exec(`DROP TABLE ${target.table};`);
  db.exec(`ALTER TABLE ${target.table}_new RENAME TO ${target.table};`);
}

// Called from openConnection AFTER ensureColumns and BEFORE ensureIndexes:
//   - after ensureColumns, so `zone`/`version` (and parent_id/role/claimed_*) already exist on
//     legacy databases and therefore land in the copied intersection instead of being reset;
//   - before ensureIndexes, so the indexes that `DROP TABLE tasks` takes down with it
//     (idx_tasks_status, idx_tasks_project, idx_tasks_parent) are all recreated right afterwards.
//
// Fully idempotent: on any database whose DDL no longer carries either dropped CHECK this returns
// immediately, before taking a backup or opening a transaction, so the steady-state cost of this
// function on every getDb() is two sqlite_master lookups.
function dropLegacyTypeStatusChecks(db: Database, dbFile: string): void {
  const targets = REBUILD_TARGETS.filter((t) => hasDroppedCheck(tableDdl(db, t.table)));
  if (targets.length === 0) return;

  // ONE backup covers both tables -- it is a snapshot of the whole database file, so taking a
  // second one for the second table would just write a duplicate.
  //
  // `VACUUM INTO` rather than fs.copyFileSync: this database runs in WAL mode (see openConnection),
  // where recently-committed pages live in the `-wal` sidecar. A raw copy of the main file alone is
  // therefore not a consistent snapshot. `VACUUM INTO` writes a fully-checkpointed, self-contained
  // database. It is also REJECTED inside a transaction ("cannot VACUUM from within a transaction"),
  // which is why it -- and the foreign_keys PRAGMA below -- must happen before BEGIN.
  //
  // Skip only when every table this rebuild can touch is empty: a database with zero tasks but a
  // populated task_templates table still contains real user data that must not be rebuilt unbacked.
  // This preserves the no-.bak behavior for fresh installs and empty test homes.
  const taskCount = (db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  const taskTemplateCount = (db.query("SELECT COUNT(*) AS c FROM task_templates").get() as { c: number }).c;
  let backupPath: string | undefined;
  if (taskCount > 0 || taskTemplateCount > 0) {
    const backup = path.resolve(backupPathFor(dbFile));
    // `VACUUM INTO` already refuses a pre-existing target, but its error message says nothing about
    // what was being attempted or why. Check explicitly so the operator sees a legible reason.
    if (fs.existsSync(backup)) {
      throw new Error(`Refusing to overwrite an existing pre-Phase-10 backup at ${backup}`);
    }
    // A failed backup ABORTS the rebuild by simply propagating: we would rather leave the database
    // in its old (working, over-constrained) shape than rebuild it with no way back. A successful
    // backup is retained unless this invocation loses the in-transaction re-probe below.
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    backupPath = backup;
    console.error(
      `aiqa: rebuilding ${targets.map((t) => t.table).join(" and ")} to drop legacy type/status CHECK ` +
        `constraints (Phase 10). Backup written to ${backup}`
    );
  }

  // Per-connection, and a SILENT NO-OP if issued inside a transaction -- hence out here, before
  // BEGIN. Restored in the finally block so no later caller on this cached connection inherits an
  // unenforced-FK database.
  db.exec("PRAGMA foreign_keys = OFF;");
  try {
    let rebuilt = false;
    const rebuild = db.transaction(() => {
      for (const target of targets) {
        // Re-probe under the write lock. Two processes can both pass the probe at the top of this
        // function concurrently; only one of them gets the IMMEDIATE lock first, and by the time the
        // loser's transaction body runs the table has already been rebuilt. Without this re-probe
        // the loser would rebuild a table that no longer has the CHECK -- harmless in outcome but a
        // second needless full-table copy, and a second backup on the way in.
        if (!hasDroppedCheck(tableDdl(db, target.table))) continue;
        rebuilt = true;
        rebuildTable(db, target);
      }
    });
    rebuild.immediate();

    // Two concurrent opens can both write a backup before either gets the write lock; the loser
    // must remove only the backup path created by this invocation, without making unlink failure fatal.
    if (backupPath !== undefined && !rebuilt) {
      try {
        fs.unlinkSync(backupPath);
      } catch {
        // Best effort: an orphan backup must never break the otherwise-successful open.
      }
    }

    // Explicit verification, not optimism. The whole rebuild ran with foreign_keys OFF, so nothing
    // stopped a mistake in the copy from orphaning child rows in the nine tables that reference
    // tasks(id). Throwing here surfaces that immediately, next to the backup path we just printed,
    // instead of handing the user a database that quietly violates its own foreign keys and only
    // misbehaves later.
    const violations = db.query("PRAGMA foreign_key_check").all() as unknown[];
    if (violations.length > 0) {
      throw new Error(
        `Phase 10 table rebuild left ${violations.length} foreign-key violation(s) in ${dbFile}. ` +
          `The database has NOT been repaired automatically; restore the .bak written next to it.`
      );
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON;");
  }
}

// getDb() used to open a brand-new sqlite connection and rerun PRAGMA + the full schema DDL on
// every single call (nearly every store.ts function calls getDb() then db.close()), which meant
// every read/write paid connection-open and schema-init overhead. We now cache one live connection
// per resolved dbPath() for the process lifetime: PRAGMA/migrations/ensureColumns only run once per
// path, and callers' `db.close()` becomes a no-op on the cached connection so they keep working
// unmodified. The cache is keyed by dbPath() (which follows AIQA_HOME), so tests that switch
// AIQA_HOME between runs still get an isolated, freshly-initialized connection per path — the
// previous path's real connection is only closed once a *different* path is requested (or at
// process exit), never in response to a caller's db.close().
type CachedConnection = { db: Database; realClose: () => void };
let cached: { path: string; conn: CachedConnection } | null = null;

function openConnection(path: string): CachedConnection {
  fs.mkdirSync(workspaceRoot(), { recursive: true });
  const db = new Database(path);
  db.exec("PRAGMA busy_timeout = 5000;");
  db.exec("PRAGMA foreign_keys = ON;");
  // Phase 5 (docs/architecture/agent-work-ledger-plan.md Section 9): WAL mode, now that service
  // mode introduces concurrent remote writers against this DB. Applied UNCONDITIONALLY -- there is
  // no mode parameter here, and none is needed: WAL is a PERSISTENT property of the database FILE,
  // not scopeable to service mode, so enabling it here affects every subsequent CLI getDb() open
  // against the same file, not just daemon/service-mode opens.
  if (process.env.AIQA_SQLITE_JOURNAL === "delete") {
    // Escape hatch (FIX S2): an operator on an unusual filesystem (e.g. certain network mounts)
    // where WAL's -shm/-wal sidecar files may not behave correctly can set this to skip the
    // WAL-conversion PRAGMA in the else-branch below -- on this open, and every future open as
    // long as the var stays set. This does NOT revert a database file that a prior run already
    // converted to WAL; that requires the separate manual recipe in README's WAL mode section
    // (the `bun -e '...PRAGMA journal_mode=DELETE;'` one-liner).
  } else {
    // FIX S3: db.exec() cannot read back a PRAGMA's result value in bun:sqlite -- must use
    // db.query(...).get() instead.
    const row = db.query("PRAGMA journal_mode = WAL").get() as { journal_mode?: string } | null;
    if (row?.journal_mode === "wal") {
      db.exec("PRAGMA synchronous = NORMAL;");
    }
    // FIX S2: this readback is NOT a full corruption guard -- on some network filesystems, -shm
    // sidecar creation may partially succeed in a way that isn't fully verifiable purely from a
    // successful pragma readback here. Be honest about this limitation rather than treating a
    // "wal" readback as a complete safety proof.
  }
  applyMigrations(db);
  ensureColumns(db);
  // Order is load-bearing: after ensureColumns (so zone/version exist and survive the copy),
  // before ensureIndexes (so the indexes DROP TABLE tasks destroys are recreated). See
  // dropLegacyTypeStatusChecks' own comment.
  dropLegacyTypeStatusChecks(db, path);
  ensureIndexes(db);
  const realClose = db.close.bind(db);
  db.close = () => {};
  return { db, realClose };
}

export function getDb(): Database {
  const path = dbPath();
  if (cached && cached.path === path) {
    return cached.conn.db;
  }
  if (cached) {
    cached.conn.realClose();
    cached = null;
  }
  const conn = openConnection(path);
  cached = { path, conn };
  return conn.db;
}

// Not part of the public store API surface: lets tests force the cached connection closed and
// dropped without needing to know about the module-private cache shape.
export function __closeCachedDbForTests(): void {
  if (cached) {
    cached.conn.realClose();
    cached = null;
  }
}

if (typeof process !== "undefined" && typeof process.on === "function") {
  process.on("exit", () => {
    if (cached) {
      cached.conn.realClose();
      cached = null;
    }
  });
}
