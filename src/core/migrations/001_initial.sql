-- Migration 001: initial schema (tables only).
--
-- This is a snapshot of the table definitions from the old `SCHEMA` constant that used to live
-- in src/core/db.ts and was rerun idempotently (CREATE TABLE IF NOT EXISTS) on every process
-- start, before the migration framework existed. It is captured here as migration 001 so fresh
-- databases and databases migrated up from a pre-migration-framework install produce identical
-- table shapes.
--
-- The status list below is inlined from src/core/status.ts's STATUSES as of this snapshot.
-- Migrations are immutable once applied (see applyMigrations()'s checksum check in db.ts) --
-- future status additions require a NEW migration that alters this CHECK constraint, not an
-- edit to this file.
--
-- Indexes are deliberately NOT part of this migration: unlike table creation (which only needs
-- to happen once and is now tracked in schema_migrations), CREATE INDEX IF NOT EXISTS is safe and
-- cheap to rerun unconditionally on every getDb() call, so it stays in db.ts's ensureIndexes()
-- (run every open, independent of migration state) exactly as it worked before this framework
-- existed. All statements here are IF NOT EXISTS so this is also safe to run unconditionally,
-- including against a legacy database that already has some or all of these tables from the old
-- SCHEMA-rerun approach (see db.ts's applyMigrations()).
CREATE TABLE IF NOT EXISTS tasks (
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
  body TEXT NOT NULL DEFAULT '',
  parent_id TEXT REFERENCES tasks(id),
  role TEXT NOT NULL DEFAULT 'task' CHECK (role IN ('task','epic')),
  claimed_by TEXT,
  claimed_until TEXT
);
CREATE TABLE IF NOT EXISTS regressions (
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
CREATE TABLE IF NOT EXISTS task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  depends_on_id TEXT NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, depends_on_id)
);
CREATE TABLE IF NOT EXISTS task_related (
  task_id TEXT NOT NULL REFERENCES tasks(id),
  related_id TEXT NOT NULL REFERENCES tasks(id),
  created_at TEXT NOT NULL,
  PRIMARY KEY (task_id, related_id)
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  command TEXT NOT NULL,
  task_id TEXT,
  detail TEXT NOT NULL DEFAULT '{}',
  actor TEXT
);
CREATE TABLE IF NOT EXISTS papercuts (
  id TEXT PRIMARY KEY,
  seq INTEGER UNIQUE NOT NULL,
  created_at TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('claude','codex','human','hook')),
  model TEXT,
  session_id TEXT,
  command TEXT,
  category TEXT NOT NULL CHECK (category IN ('tool-failure','documentation','setup','flaky-command','misleading-error','stale-cache','workflow')),
  message TEXT NOT NULL,
  suspected_cause TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','promoted','resolved','ignored')),
  aiqa_task_id TEXT,
  project TEXT NOT NULL,
  resolution TEXT,
  occurrences INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS verification_runs (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  command TEXT NOT NULL,
  exit_code INTEGER NOT NULL,
  output TEXT NOT NULL DEFAULT '',
  commit_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  actor TEXT
);
CREATE TABLE IF NOT EXISTS task_scope (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  files TEXT NOT NULL DEFAULT '[]',
  globs TEXT NOT NULL DEFAULT '[]',
  baseline_repo TEXT NOT NULL DEFAULT '',
  baseline_commit TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS task_policy (
  task_id TEXT PRIMARY KEY REFERENCES tasks(id),
  require_independent_reviewer TEXT NOT NULL DEFAULT 'false' CHECK (require_independent_reviewer IN ('true','false')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS project_profiles (
  project TEXT PRIMARY KEY,
  repo TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT '',
  test_cmd TEXT NOT NULL DEFAULT '',
  typecheck_cmd TEXT NOT NULL DEFAULT '',
  build_cmd TEXT NOT NULL DEFAULT '',
  default_risk TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS attempts (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  actor TEXT,
  start_commit TEXT NOT NULL DEFAULT '',
  end_commit TEXT,
  outcome TEXT CHECK (outcome IN ('succeeded','abandoned','superseded')),
  summary TEXT,
  started_at TEXT NOT NULL,
  ended_at TEXT
);
CREATE TABLE IF NOT EXISTS task_templates (
  project TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('bug','feature','regression')),
  risk TEXT NOT NULL,
  criteria TEXT NOT NULL DEFAULT '[]',
  testplan TEXT NOT NULL DEFAULT '[]',
  regression_required TEXT NOT NULL DEFAULT 'false' CHECK (regression_required IN ('true','false')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project, type, risk)
);
