-- Durable per-prefix id counters, one row per id space (QA, AT, REV, REG, VR, LEASE). Replaces
-- the MAX(seq)-over-surviving-rows allocation pattern: that pattern re-derives "next id" from the
-- live table on every create, so once a row is deleted (deleteTaskRows empties tasks/attempts/
-- reviews/regressions/verification_runs/task_leases for a deleted task) the newest id becomes
-- available again and can be handed out a second time. `next_seq` is the next value this prefix
-- will hand out; nothing in this codebase is permitted to lower it (see db.ts's raiseIdCounterFloor
-- and nextSeq -- both only ever read-then-increment or read-then-raise, never decrement).

CREATE TABLE IF NOT EXISTS id_counters (
  prefix TEXT PRIMARY KEY,
  next_seq INTEGER NOT NULL
);
