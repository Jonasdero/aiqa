-- Alias layer for the per-project prefix rename (migration 009's backfill-prefix-renumber.ts):
-- a renumbered task keeps its old QA-#### id here so every id-taking read/write path can still
-- resolve it (see src/core/store.ts's resolveTaskId). NULL means "never renamed", the common case.
ALTER TABLE tasks ADD COLUMN legacy_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_tasks_legacy_id ON tasks(legacy_id) WHERE legacy_id IS NOT NULL;

-- Prefix-integrity hardening: let the DB own project-prefix uniqueness instead of the CLI's
-- plain-SELECT-then-INSERT TOCTOU (src/commands/project.ts's former assertValidProjectPrefix).
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_prefix ON project_profiles(prefix) WHERE prefix IS NOT NULL;
