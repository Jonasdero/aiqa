-- Durable watermark for the events.jsonl projection (src/core/git.ts's writeEventsJsonl):
-- last_event_id is the highest `events.id` already written to disk, file_size is that file's byte
-- length at the moment the watermark was recorded. A single row (id=1 by construction) is all this
-- needs -- there is only ever one events.jsonl. On the next write, if the file's current size still
-- matches file_size, everything up to last_event_id is trusted as already on disk and only newer
-- rows are appended; any mismatch (deleted, truncated, tampered) is treated as untrustworthy and
-- triggers a full rebuild, so this projection can only ever fail loud (full rebuild), never silently
-- append past corruption.

CREATE TABLE IF NOT EXISTS events_jsonl_export (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_event_id INTEGER NOT NULL,
  file_size INTEGER NOT NULL
);
