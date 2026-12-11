import type { Database } from "bun:sqlite";
import type { RequestContext } from "./context";
import { resolvePrincipalId } from "./principals";
import { nowIso } from "./task";
import { redactValue } from "./redact";

// Phase 7 (docs/architecture/agent-work-ledger-plan.md Section 9): idempotency_records support
// for safe retries of /api/v1 mutating routes. See migration 004
// (src/core/migrations/004_idempotency.sql) for the table shape and why there is no separate
// `state` column.

// Non-empty printable ASCII, <=255 chars.
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/;

export function idempotencyTtlMs(): number {
  return Number(process.env.AIQA_IDEMPOTENCY_TTL_MS) || 24 * 60 * 60 * 1000;
}

// Controls the retry hint only; age never authorizes repeating an uncertain operation. A pending
// row never expires: after a crash the mutation may already be durable, so re-executing could
// duplicate a side effect.
export function pendingStaleMs(): number {
  return Number(process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS) || 300_000;
}

export type BeginOutcome =
  | { kind: "execute"; createdAt: string } // createdAt identifies this execution's row for completeIdempotent
  | { kind: "replay"; status: number; body: unknown }
  | { kind: "conflict" } // different request_hash for same key -> 409 idempotency_key_reuse
  | { kind: "in_flight" }; // same hash and no recorded response -> 409
export type BeginResult = BeginOutcome | { kind: "busy" };

type IdempotencyRow = {
  principal_id: string;
  operation: string;
  idempotency_key: string;
  request_hash: string;
  response_status: number | null;
  response_body: string | null;
  created_at: string;
  completed_at: string | null;
  expires_at: string;
};

// Throttle state for pruneExpiredIdempotencyRecords: at most once per hour per process.
let lastPruneAt = 0;
const PRUNE_THROTTLE_MS = 60 * 60 * 1000;

// Test-only: resets the hourly prune throttle so tests can deterministically exercise "second
// call within the hour is a no-op" without waiting a real hour or mocking Date globally.
export function __resetPruneThrottleForTests(): void {
  lastPruneAt = 0;
}

export function pruneExpiredIdempotencyRecords(db: Database, now: string = nowIso()): number {
  const nowMs = Date.now();
  if (nowMs - lastPruneAt < PRUNE_THROTTLE_MS) return 0;
  lastPruneAt = nowMs;
  const info = db.query("DELETE FROM idempotency_records WHERE expires_at <= $now AND completed_at IS NOT NULL").run({ $now: now });
  return info.changes;
}

function isBusyError(err: unknown): boolean {
  return err instanceof Error && /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(err.message);
}

// FIX-7: this write path does NOT take withMutationLock first, unlike every other write path in
// this codebase, so it CAN collide with a CLI process holding the file lock (which serializes CLI
// commands, not SQLite transactions directly) or another concurrent HTTP request's own
// transaction. A SQLITE_BUSY/SQLITE_LOCKED thrown by the transaction attempt itself is mapped to
// {kind:"busy"} here rather than left to propagate as a raw 500.
//
// Constraint: this function is FULLY SYNCHRONOUS inside the transaction callback below -- no
// `await` anywhere in that callback body. An `await` there would hold the transaction open across
// a yield on the single process-wide cached connection (src/core/db.ts), letting a second
// request's own db.transaction() attempt nest against it -- a hazard, not a supported pattern.
export function beginIdempotent(
  db: Database,
  ctx: RequestContext,
  operation: string,
  key: string,
  requestHash: string,
  now: string = nowIso()
): BeginResult {
  try {
    const tx = db.transaction((): BeginOutcome => {
      const principalId = resolvePrincipalId(db, ctx); // FIX-6: inside this transaction, never before it.

      // Lazy per-key expiry: if a previous record for this exact key expired, delete it so the
      // INSERT below proceeds clean.
      db.query(
        "DELETE FROM idempotency_records WHERE principal_id=$principal_id AND operation=$operation AND idempotency_key=$key AND expires_at<=$now AND completed_at IS NOT NULL"
      ).run({ $principal_id: principalId, $operation: operation, $key: key, $now: now });

      const ttlMs = idempotencyTtlMs();
      const expiresAt = new Date(new Date(now).getTime() + ttlMs).toISOString();

      try {
        db.query(
          `INSERT INTO idempotency_records
             (principal_id, operation, idempotency_key, request_hash, response_status, response_body, created_at, completed_at, expires_at)
           VALUES ($principal_id,$operation,$key,$request_hash,NULL,NULL,$created_at,NULL,$expires_at)`
        ).run({
          $principal_id: principalId,
          $operation: operation,
          $key: key,
          $request_hash: requestHash,
          $created_at: now,
          $expires_at: expiresAt,
        });
        return { kind: "execute", createdAt: now };
      } catch {
        // PK violation: an existing row for (principal_id, operation, idempotency_key). Read it
        // back inside this same transaction to see committed state.
        const existing = db
          .query(
            "SELECT * FROM idempotency_records WHERE principal_id=$principal_id AND operation=$operation AND idempotency_key=$key"
          )
          .get({ $principal_id: principalId, $operation: operation, $key: key }) as IdempotencyRow | null;
        if (!existing) throw new Error("idempotency_records row vanished mid-transaction");

        if (existing.request_hash !== requestHash) {
          return { kind: "conflict" };
        }
        if (existing.completed_at !== null) {
          return { kind: "replay", status: existing.response_status ?? 0, body: JSON.parse(existing.response_body ?? "null") };
        }
        // A crash may have occurred after the mutation committed. Age cannot prove it did not.
        return { kind: "in_flight" };
      }
    });
    return tx.immediate();
  } catch (err) {
    if (isBusyError(err)) return { kind: "busy" };
    throw err;
  } finally {
    // Best-effort, throttled bulk prune -- composes cleanly here rather than adding a second
    // transaction at every call site. Failure here must never break the begin/complete
    // contract.
    try {
      pruneExpiredIdempotencyRecords(db, now);
    } catch {
      /* best-effort */
    }
  }
}

// `createdAt` is the value beginIdempotent returned for this execution: only that row is completed,
// so a slow request can never write its response into a replacement row.
// FIX-2: jsonBody may legitimately be undefined (not every ApiResult carries .json) -- always
// stringify `jsonBody ?? null`, never let `undefined` reach a NOT NULL-violating bind.
//
// Fully synchronous (same reasoning as beginIdempotent above) -- no `await` in any transaction
// callback in this module.
export function completeIdempotent(
  db: Database,
  principalId: string,
  operation: string,
  key: string,
  status: number,
  jsonBody: unknown,
  createdAt: string,
  now: string = nowIso()
): void {
  db.query(
    `UPDATE idempotency_records SET response_status=$status, response_body=$body, completed_at=$now
     WHERE principal_id=$principal_id AND operation=$operation AND idempotency_key=$key AND created_at=$created_at AND completed_at IS NULL`
  ).run({
    $status: status,
    $body: JSON.stringify(redactValue(jsonBody ?? null)),
    $now: now,
    $principal_id: principalId,
    $operation: operation,
    $key: key,
    $created_at: createdAt,
  });
}
