-- Phase 8 (docs/architecture/agent-work-ledger-plan.md Section 9): reviews, a real, queryable
-- record of independent-review evidence -- replaces the actor-diffing inference
-- (implementationActor()/finalVerificationActor() comparison) the pre-Phase-8
-- independentReviewProblems() check used. Pure CREATE TABLE IF NOT EXISTS + inline indexes,
-- matching migration 003/004's precedent (see 001_initial.sql's header comment for why this is
-- safe to run unconditionally, including against a legacy DB).
--
-- Deliberately NO `attempt_id` column (matches migration 003's FIX M1 precedent for task_leases):
-- no real consumer, and it would be an FK hazard against an attempt later closed as `superseded`.
--
-- No separate idx_reviews_seq -- `seq INTEGER NOT NULL UNIQUE` already creates an implicit unique
-- index, matching task_leases.seq's precedent of not adding a redundant explicit index.

CREATE TABLE IF NOT EXISTS reviews (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  task_id TEXT NOT NULL REFERENCES tasks(id),
  reviewer_principal_id TEXT NOT NULL REFERENCES principals(id),
  reviewer_actor TEXT NOT NULL,
  reviewed_commit TEXT NOT NULL,
  reviewed_diff_hash TEXT NOT NULL,
  verdict TEXT NOT NULL CHECK (verdict IN ('approved','changes_requested','rejected')),
  findings TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_task ON reviews(task_id);
CREATE INDEX IF NOT EXISTS idx_reviews_state ON reviews(task_id, reviewed_commit, reviewed_diff_hash);
CREATE INDEX IF NOT EXISTS idx_reviews_reviewer ON reviews(reviewer_principal_id);
