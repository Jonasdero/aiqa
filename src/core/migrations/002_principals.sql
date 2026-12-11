-- Phase 3 (docs/architecture/agent-work-ledger-plan.md Section 2/3/9): principals + scoped
-- tokens. Pure CREATE TABLE IF NOT EXISTS, no ALTER — legacy DBs backfill these tables through the
-- exact same idempotent-rerun path fresh DBs use (see 001_initial.sql's header comment and
-- src/core/db.ts's applyMigrations). `tasks.zone` is added separately via ensureColumn() in
-- src/core/db.ts, not here, since it's an ALTER on an existing table rather than a new table.

CREATE TABLE IF NOT EXISTS principals (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL CHECK (type IN ('human','agent','service')),
  disabled_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS principal_tokens (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  principal_id TEXT NOT NULL REFERENCES principals(id),
  token_prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  scopes TEXT NOT NULL DEFAULT '[]',
  zones TEXT NOT NULL DEFAULT '[]',
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);
