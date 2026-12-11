-- Per-project ticket id prefix (additive, backward-compatible). NULL/empty means "no prefix set",
-- and every task-id allocator (src/core/store.ts's createTask/promotePapercut) falls back to "QA"
-- in that case, so every project profile that predates this migration keeps producing QA-#### ids
-- unchanged.

ALTER TABLE project_profiles ADD COLUMN prefix TEXT;
