-- Only locally executed verification commands can satisfy the completion policy.
-- Existing records have unknown provenance and must be re-run.
CREATE TABLE IF NOT EXISTS trusted_verification_runs (
  verification_id TEXT PRIMARY KEY REFERENCES verification_runs(id) ON DELETE CASCADE
);
