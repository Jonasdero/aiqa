import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { dbPath } from "../../src/core/paths";
import { localHumanContext } from "../../src/core/context";
import {
  beginIdempotent,
  completeIdempotent,
  pruneExpiredIdempotencyRecords,
  __resetPruneThrottleForTests,
} from "../../src/core/idempotency";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-idempotency-"));
  process.env.AIQA_HOME = tmpHome;
  __resetPruneThrottleForTests();
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS;
  delete process.env.AIQA_IDEMPOTENCY_TTL_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const ctx = () => localHumanContext();

function principalIdFor(db: Database, key: string): string {
  const row = db.query("SELECT principal_id FROM idempotency_records WHERE idempotency_key=?").get(key) as {
    principal_id: string;
  };
  return row.principal_id;
}

function createdAtFor(db: Database, key: string): string {
  return (db.query("SELECT created_at FROM idempotency_records WHERE idempotency_key=?").get(key) as { created_at: string }).created_at;
}

test("begin -> execute, complete, then a second begin with the same key+hash replays the completed response", () => {
  const db = getDb();
  const c = ctx();
  const first = beginIdempotent(db, c, "op", "key-1", "hash-a");
  expect(first).toMatchObject({ kind: "execute" });

  completeIdempotent(db, principalIdFor(db, "key-1"), "op", "key-1", 200, { ok: true }, createdAtFor(db, "key-1"));

  const second = beginIdempotent(db, c, "op", "key-1", "hash-a");
  expect(second).toEqual({ kind: "replay", status: 200, body: { ok: true } });
});

test("a completed record whose original response body was JSON null replays null, not a crash", () => {
  const db = getDb();
  const c = ctx();
  beginIdempotent(db, c, "op", "key-null", "hash-a");
  completeIdempotent(db, principalIdFor(db, "key-null"), "op", "key-null", 204, undefined, createdAtFor(db, "key-null"));

  const replay = beginIdempotent(db, c, "op", "key-null", "hash-a");
  expect(replay).toEqual({ kind: "replay", status: 204, body: null });
});

test("a different request_hash for the same key -> conflict", () => {
  const db = getDb();
  const c = ctx();
  beginIdempotent(db, c, "op", "key-2", "hash-a");
  const outcome = beginIdempotent(db, c, "op", "key-2", "hash-b");
  expect(outcome).toEqual({ kind: "conflict" });
});

test("a pending record still within the stale window -> in_flight", () => {
  const db = getDb();
  const c = ctx();
  beginIdempotent(db, c, "op", "key-3", "hash-a");
  const outcome = beginIdempotent(db, c, "op", "key-3", "hash-a");
  expect(outcome).toEqual({ kind: "in_flight" });
});

test("an unresolved operation is never executed again after its pending window and TTL", () => {
  process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS = "10";
  process.env.AIQA_IDEMPOTENCY_TTL_MS = "10";
  const db = getDb();
  const c = ctx();
  expect(beginIdempotent(db, c, "op", "uncertain", "hash")).toMatchObject({ kind: "execute" });
  Bun.sleepSync(30);
  __resetPruneThrottleForTests();
  pruneExpiredIdempotencyRecords(db);
  expect(beginIdempotent(db, c, "op", "uncertain", "hash")).toEqual({ kind: "in_flight" });
});

test("a slow request completes only the row it created, never a replacement row", () => {
  const db = getDb();
  const c = ctx();
  const first = beginIdempotent(db, c, "op", "key-gen", "hash-a", new Date(Date.now() - 2000).toISOString());
  expect(first.kind).toBe("execute");
  const principal = principalIdFor(db, "key-gen");
  // Operator wipes the pending row; a retry creates a replacement under the same key.
  db.query("DELETE FROM idempotency_records WHERE idempotency_key='key-gen'").run();
  const second = beginIdempotent(db, c, "op", "key-gen", "hash-a", new Date(Date.now() - 1000).toISOString());
  if (first.kind !== "execute" || second.kind !== "execute") throw new Error("expected execute");

  completeIdempotent(db, principal, "op", "key-gen", 200, { stale: true }, first.createdAt);
  expect(beginIdempotent(db, c, "op", "key-gen", "hash-a")).toEqual({ kind: "in_flight" });

  completeIdempotent(db, principal, "op", "key-gen", 200, { fresh: true }, second.createdAt);
  expect(beginIdempotent(db, c, "op", "key-gen", "hash-a")).toEqual({ kind: "replay", status: 200, body: { fresh: true } });
});

test("a pending record past the stale window remains blocked", () => {
  process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS = "10";
  const db = getDb();
  const c = ctx();
  beginIdempotent(db, c, "op", "key-4", "hash-a");
  Bun.sleepSync(30);
  const outcome = beginIdempotent(db, c, "op", "key-4", "hash-a");
  expect(outcome).toEqual({ kind: "in_flight" });
});

test("an expired row is deleted and the key re-executes cleanly", () => {
  process.env.AIQA_IDEMPOTENCY_TTL_MS = "10";
  const db = getDb();
  const c = ctx();
  beginIdempotent(db, c, "op", "key-5", "hash-a");
  completeIdempotent(db, principalIdFor(db, "key-5"), "op", "key-5", 200, { ok: true }, createdAtFor(db, "key-5"));
  Bun.sleepSync(30);
  const outcome = beginIdempotent(db, c, "op", "key-5", "hash-a");
  expect(outcome).toMatchObject({ kind: "execute" });
});

test("pruneExpiredIdempotencyRecords deletes only expired rows and is throttled to once per hour per process", () => {
  const db = getDb();
  const c = ctx();
  process.env.AIQA_IDEMPOTENCY_TTL_MS = "10";
  beginIdempotent(db, c, "op", "expiring", "hash-a");
  completeIdempotent(db, principalIdFor(db, "expiring"), "op", "expiring", 200, {}, createdAtFor(db, "expiring"));
  delete process.env.AIQA_IDEMPOTENCY_TTL_MS;
  beginIdempotent(db, c, "op", "fresh", "hash-b");
  Bun.sleepSync(30);

  __resetPruneThrottleForTests();
  const firstPrune = pruneExpiredIdempotencyRecords(db);
  expect(firstPrune).toBe(1);
  const remaining = db.query("SELECT idempotency_key FROM idempotency_records").all() as Array<{
    idempotency_key: string;
  }>;
  expect(remaining.map((r) => r.idempotency_key)).toEqual(["fresh"]);

  // Second call within the same hour (throttle NOT reset) is a no-op even if more rows expire.
  const secondPrune = pruneExpiredIdempotencyRecords(db);
  expect(secondPrune).toBe(0);
});

test("beginIdempotent maps a real competing transaction's SQLITE_BUSY to the busy outcome instead of throwing raw", () => {
  const dbA = getDb();
  dbA.exec("PRAGMA busy_timeout = 50;"); // keep the test fast; still long enough to observe contention
  const c = ctx();

  // A second, separate connection to the same DB file holds a real BEGIN IMMEDIATE write lock,
  // forcing beginIdempotent's own transaction to hit SQLITE_BUSY / "database is locked".
  const second = new Database(dbPath());
  second.exec("PRAGMA busy_timeout = 0;");
  second.exec("BEGIN IMMEDIATE;");
  try {
    const outcome = beginIdempotent(dbA, c, "op", "key-busy", "hash-a");
    expect(outcome).toEqual({ kind: "busy" });
  } finally {
    second.exec("COMMIT;");
    second.close();
  }
});
