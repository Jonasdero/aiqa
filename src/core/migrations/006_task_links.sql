-- Phase 11 (docs/architecture/agent-work-ledger-plan.md Section 9): generic external task links.
-- Pure CREATE TABLE IF NOT EXISTS + inline indexes, matching migrations 003/004/005. `system`
-- and `relation` are free-form slugs validated by the application; core contains no provider enum,
-- provider-specific branch, or synchronization behavior.

CREATE TABLE IF NOT EXISTS task_links (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  system TEXT NOT NULL,
  relation TEXT NOT NULL,
  external_id TEXT NOT NULL,
  url TEXT,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  UNIQUE(task_id, system, relation, external_id)
);
CREATE INDEX IF NOT EXISTS idx_task_links_task ON task_links(task_id);
CREATE INDEX IF NOT EXISTS idx_task_links_external ON task_links(system, relation, external_id);
