-- GitHub Issues sync (src/core/github-sync.ts). github_repo NULL = sync off.
ALTER TABLE project_profiles ADD COLUMN github_repo TEXT;
ALTER TABLE project_profiles ADD COLUMN github_since TEXT;   -- opt-in instant = cutoff
ALTER TABLE project_profiles ADD COLUMN github_cursor TEXT;  -- start of last fully clean run

-- Per-task 3-way merge base. Each side keeps its own hash because push and pull apply different
-- lossy transforms. No FK: task ids are never reused and orphan rows are harmless.
CREATE TABLE IF NOT EXISTS github_sync (
  task_id TEXT PRIMARY KEY,
  issue TEXT NOT NULL,
  title_l TEXT NOT NULL, title_r TEXT NOT NULL,
  body_l TEXT NOT NULL,  body_r TEXT NOT NULL,
  status_l TEXT NOT NULL,
  state_r TEXT NOT NULL CHECK (state_r IN ('open','completed','not_planned')),
  comments_through TEXT NOT NULL,
  synced_at TEXT NOT NULL
);
