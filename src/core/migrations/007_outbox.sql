-- Phase 12: transactional outbox. This is deliberately a NEW table, not an ensureColumn ALTER.
-- `aggregate_id` is intentionally not a foreign key: an outbox row is a durable notification
-- ledger and must survive deletion of its aggregate. deleteTaskRows therefore must not remove it.

CREATE TABLE IF NOT EXISTS outbox (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL UNIQUE,
  event_type TEXT NOT NULL,
  aggregate_type TEXT NOT NULL,
  aggregate_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  attempts INTEGER NOT NULL DEFAULT 0,
  available_at TEXT NOT NULL,
  published_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);

-- Covers the publisher's due-row predicate and oldest-first ordering.
CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(published_at, available_at, seq);
CREATE INDEX IF NOT EXISTS idx_outbox_aggregate ON outbox(aggregate_type, aggregate_id, seq);
