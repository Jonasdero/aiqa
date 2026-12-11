-- Phase 6 (docs/architecture/agent-work-ledger-plan.md Section 9): task_leases, a SECOND, SEPARATE
-- reservation mechanism added ALONGSIDE tasks.claimed_by/claimed_until, not a replacement -- see
-- the doc's Phase 6 amendment. Pure CREATE TABLE IF NOT EXISTS, no ALTER, matching 001/002's
-- legacy-DB-compatible pattern (see 001_initial.sql's header comment).
--
-- FIX M1: deliberately NO `attempt_id` column, even though an earlier draft of this schema had
-- one. At claim time the task usually isn't `in_progress` yet, so an attempt_id would almost
-- always be NULL, and a non-NULL value could point at an attempt later closed as `superseded` --
-- an FK hazard (see FIX B1 in store.ts's deleteTaskRows) with no real consumer. `version_at_claim`
-- IS kept: it has a real consumer (returned to the caller as the basis for a future
-- `expectedVersion` CAS write).

CREATE TABLE IF NOT EXISTS task_leases (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  principal_id TEXT NOT NULL REFERENCES principals(id),
  lease_token_hash TEXT NOT NULL UNIQUE,
  acquired_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  released_at TEXT,
  version_at_claim INTEGER NOT NULL
);

-- Enforces "at most one live lease per task" at the DB layer (not just in application code): a
-- partial unique index over released_at IS NULL means only one row per task_id can ever have a
-- NULL released_at at a time. claimTaskLease's INSERT relies on a UNIQUE-violation here to detect
-- "lost the race to another claimer" without a separate SELECT-then-INSERT TOCTOU gap.
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_leases_one_active ON task_leases(task_id) WHERE released_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_task_leases_task ON task_leases(task_id);
CREATE INDEX IF NOT EXISTS idx_task_leases_principal ON task_leases(principal_id);
