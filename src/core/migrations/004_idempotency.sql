-- Phase 7 (docs/architecture/agent-work-ledger-plan.md Section 9): idempotency_records, backing
-- safe client retries of /api/v1 mutating routes. Pure CREATE TABLE IF NOT EXISTS + inline
-- indexes, matching migration 003's precedent of indexes living in the migration file rather than
-- in ensureIndexes() (src/core/db.ts).
--
-- No separate `state` column -- `completed_at IS NULL` is the pending predicate. This is
-- deliberate: a `state` enum would just be a second, derivable source of truth that can drift from
-- the actual completion fields (response_status/response_body/completed_at); reading the real
-- columns can never disagree with itself.
--
-- Request BODIES are NEVER stored here -- only their sha256 (request_hash, computed by
-- src/server/idempotency.ts's computeRequestHash). A lease token or any other secret-shaped value
-- submitted in a request body never lands in this table via the request side. Response bodies ARE
-- stored -- this is why a completed claim's response, including its one-time lease token, is
-- retrievable verbatim on replay. This is intentional (see the architecture doc's Phase 7 risk
-- note about same-key reuse across local processes replaying each other's cached response).

CREATE TABLE IF NOT EXISTS idempotency_records (
  principal_id TEXT NOT NULL REFERENCES principals(id),
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  response_status INTEGER,
  response_body TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (principal_id, operation, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_idempotency_expires ON idempotency_records(expires_at);
