import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import type { RequestContext } from "./context";
import { constantTimeEqual, sha256Hex } from "./crypto";
import { nextSeq, seedLeaseCounter } from "./db";
import { resolvePrincipalId } from "./principals";
import { allocateWithRetry, insertEvent, requireCurrentTaskZone } from "./store";
import { enqueueOutbox } from "./outbox";
import { nowIso } from "./task";

// Phase 6 (docs/architecture/agent-work-ledger-plan.md Section 9): task_leases, a renewable
// implementer-held reservation on a task, ADDED ALONGSIDE tasks.claimed_by/claimed_until +
// claimTask() (src/commands/next.ts / src/core/store.ts), NOT a replacement. The two mechanisms
// serve different callers today: claimTask backs `aiqa next`'s short-lived "someone is about to
// look at this" reservation; task_leases backs an explicit, renewable "I am actively implementing
// this" hold that a caller acquires, heartbeats, and releases on its own schedule. The actual
// generalization/cutover (removing claimed_by/claimed_until, migrating next.ts onto leases) is
// explicitly deferred to Phase 14 (remote CLI) -- see the doc's Phase 6 amendment.

export const LEASE_TOKEN_SCHEME = "aiqa_lease_";

// FIX M9: deliberately does NOT import claimTtlMs from src/commands/next.ts -- that helper is
// unexported and lives in a command module, not a shared core module. Read the env var directly
// here instead, following the exact same env-driven-default pattern next.ts's own claimTtlMs uses
// (AIQA_CLAIM_TTL_MS), just under a distinct name so the two TTL policies can be tuned
// independently even though they currently share the same 15-minute default.
function leaseTtlMs(): number {
  return Number(process.env.AIQA_LEASE_TTL_MS) || 15 * 60 * 1000;
}

// Per-heartbeat extension cap: a single heartbeat call can never push a lease's expiry more than
// 24h into the future, regardless of a caller-requested ttlMs, bounding how long a runaway/abusive
// heartbeat loop could hold a task hostage from one call.
export const MAX_LEASE_EXTENSION_MS = 24 * 60 * 60 * 1000;

export interface TaskLease {
  id: string;
  taskId: string;
  principalId: string;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  releasedAt: string | null;
  versionAtClaim: number;
}

export class LeaseHeldError extends Error {
  readonly code = "lease_held" as const;
  readonly taskId: string;
  readonly leaseId: string;
  readonly expiresAt: string;
  constructor(taskId: string, leaseId: string, expiresAt: string) {
    super(`Task ${taskId} already has an active lease (${leaseId}) until ${expiresAt}`);
    this.taskId = taskId;
    this.leaseId = leaseId;
    this.expiresAt = expiresAt;
  }
}

export class LeaseNotOwnedError extends Error {
  readonly code = "lease_not_owned" as const;
  readonly leaseId: string;
  constructor(leaseId: string) {
    super(`Lease ${leaseId} is not owned by the calling principal/token`);
    this.leaseId = leaseId;
  }
}

export class LeaseInvalidError extends Error {
  readonly code: "lease_released" | "lease_expired" | "lease_not_found";
  readonly leaseId: string;
  constructor(code: "lease_released" | "lease_expired" | "lease_not_found", leaseId: string) {
    const reason = code === "lease_released" ? "already released" : code === "lease_expired" ? "expired" : "not found";
    super(`Lease ${leaseId} is ${reason}`);
    this.code = code;
    this.leaseId = leaseId;
  }
}

type TaskLeaseRow = {
  id: string;
  seq: number;
  task_id: string;
  principal_id: string;
  lease_token_hash: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  released_at: string | null;
  version_at_claim: number;
};

function rowToLease(row: TaskLeaseRow): TaskLease {
  return {
    id: row.id,
    taskId: row.task_id,
    principalId: row.principal_id,
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
    versionAtClaim: row.version_at_claim,
  };
}

// FIX B2: predicate MUST be `released_at IS NULL AND expires_at > now` -- an expired-but-
// unreclaimed lease (the normal post-crash state) must NOT count as active, or `aiqa done` becomes
// permanently unblockable with no escape hatch until someone reclaims via a new claim.
//
// FIX M2: pure read -- NO withMutationLock, NO transaction of its own. Callers (runMove,
// doneProblems, importFromMarkdown's done path) already hold the mutation lock or are inside their
// own transaction, and withFileLock is NOT reentrant (a nested acquire spins to its deadline and
// throws).
export function activeLeaseFor(db: Database, taskId: string, now: string = nowIso()): TaskLease | null {
  const row = db
    .query("SELECT * FROM task_leases WHERE task_id=$task_id AND released_at IS NULL AND expires_at > $now")
    .get({ $task_id: taskId, $now: now }) as TaskLeaseRow | null;
  return row ? rowToLease(row) : null;
}

// FIX M5: ownership check runs BEFORE any idempotent short-circuit at every call site that uses
// it, so a non-owner probing release/abandon on an already-released lease can never use a 200
// response to learn the lease exists/existed.
//
// Honesty note (FIX F2): this only guarantees cross-principal non-transferability once distinct
// remote principals exist (Phase 14). Today every local caller (CLI, local-mode HTTP via
// localHumanContext(), which always resolves principalId: null) collapses onto the same
// `local-operator` principal, so within that one identity, raw token possession alone transfers
// ownership. The token-hash check below is still real and still required in all cases.
export function assertLeaseOwner(db: Database, lease: TaskLease, ctx: RequestContext, rawToken: string): void {
  const row = db.query("SELECT lease_token_hash FROM task_leases WHERE id=?").get(lease.id) as
    | { lease_token_hash: string }
    | null;
  if (!row || !constantTimeEqual(row.lease_token_hash, sha256Hex(rawToken))) {
    throw new LeaseNotOwnedError(lease.id);
  }
  const expectedPrincipalId = resolvePrincipalId(db, ctx);
  if (lease.principalId !== expectedPrincipalId) {
    throw new LeaseNotOwnedError(lease.id);
  }
}

export function claimTaskLease(
  db: Database,
  taskId: string,
  ctx: RequestContext,
  opts?: { ttlMs?: number }
): { lease: TaskLease; rawToken: string } {
  return allocateWithRetry(db, (): { lease: TaskLease; rawToken: string } => {
    const now = nowIso();

    const taskRow = db.query("SELECT id, version FROM tasks WHERE id=?").get(taskId) as
      | { id: string; version: number }
      | null;
    if (!taskRow) throw new Error(`Task not found: ${taskId}`);
    requireCurrentTaskZone(db, taskId, ctx);

    const active = activeLeaseFor(db, taskId, now);
    const principalId = resolvePrincipalId(db, ctx);

    // Step 1: an active (non-expired, unreleased) lease already exists. Another principal is
    // rejected. An authenticated principal (ctx.principalId set) re-claiming its own lease is the
    // recovery path for a lost one-time token (for example after a server restart): it rotates the
    // token, so the new raw token is returned, only its hash is stored, and the old token stops
    // working. Local callers all share one identity (principalId null), so they never rotate: that
    // would let a second local agent silently kill the first one's token.
    if (active) {
      if (active.principalId !== principalId || ctx.principalId === null) {
        throw new LeaseHeldError(taskId, active.id, active.expiresAt);
      }
      const rotatedToken = LEASE_TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
      const rotatedTtlMs = Math.min(opts?.ttlMs ?? leaseTtlMs(), MAX_LEASE_EXTENSION_MS);
      const rotatedExpiresAt = new Date(Date.now() + rotatedTtlMs).toISOString();
      db.query("UPDATE task_leases SET lease_token_hash=$hash, heartbeat_at=$now, expires_at=$expires_at WHERE id=$id").run({
        $hash: sha256Hex(rotatedToken), $now: now, $expires_at: rotatedExpiresAt, $id: active.id,
      });
      insertEvent(db, "lease.token_rotate", taskId, { lease_id: active.id, ttl_ms: rotatedTtlMs }, ctx);
      return { lease: { ...active, heartbeatAt: now, expiresAt: rotatedExpiresAt }, rawToken: rotatedToken };
    }

    // Step 2: reclaim any expired-but-unreleased row(s) for this task (defensively, there should be
    // at most one given the partial unique index) BEFORE inserting the new one, emitting an audit
    // event naming the previous holder + expiry.
    const staleRows = db
      .query("SELECT id, principal_id, expires_at FROM task_leases WHERE task_id=$task_id AND released_at IS NULL AND expires_at <= $now")
      .all({ $task_id: taskId, $now: now }) as { id: string; principal_id: string; expires_at: string }[];
    for (const stale of staleRows) {
      db.query("UPDATE task_leases SET released_at=$now WHERE id=$id AND released_at IS NULL").run({
        $now: now,
        $id: stale.id,
      });
      insertEvent(
        db,
        "lease.reclaim",
        taskId,
        {
          lease_id: stale.id,
          previous_principal_id: stale.principal_id,
          previous_expires_at: stale.expires_at,
          reclaimed_by_principal_id: principalId,
        },
        ctx
      );
      enqueueOutbox(db, {
        eventType: "task.lease_expired",
        aggregateType: "task",
        aggregateId: taskId,
        discriminator: stale.id,
        payload: { task_id: taskId, lease_id: stale.id, state: "expired" },
      });
    }

    // FIX M7: the raw token is generated INSIDE this transaction callback, not before it -- a retry
    // on a UNIQUE collision (lease_token_hash or idx_task_leases_one_active) generates a fresh
    // token / re-evaluates state, rather than resubmitting a doomed value.
    const rawToken = LEASE_TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
    const leaseTokenHash = sha256Hex(rawToken);
    // Cap the claim-time TTL the same way heartbeatLease caps extensions -- otherwise a caller
    // could mint a lease with an arbitrary ttlMs that outlives the abuse-prevention window in one shot.
    const requestedTtlMs = opts?.ttlMs ?? leaseTtlMs();
    const ttlMs = Math.min(requestedTtlMs, MAX_LEASE_EXTENSION_MS);
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();

    // Durable counter (db.ts's id_counters, migration 008): deleteTaskRows empties `task_leases`
    // for a deleted task, so MAX(seq) over the live table alone would let a deleted task's LEASE
    // id be minted again -- this space had NO reuse guard at all before this counter existed.
    const seq = nextSeq(db, "LEASE", () => seedLeaseCounter(db));
    const id = `LEASE-${String(seq).padStart(4, "0")}`;

    try {
      db.query(
        `INSERT INTO task_leases
           (id, seq, task_id, principal_id, lease_token_hash, acquired_at, heartbeat_at, expires_at, released_at, version_at_claim)
         VALUES ($id,$seq,$task_id,$principal_id,$lease_token_hash,$acquired_at,$heartbeat_at,$expires_at,NULL,$version_at_claim)`
      ).run({
        $id: id,
        $seq: seq,
        $task_id: taskId,
        $principal_id: principalId,
        $lease_token_hash: leaseTokenHash,
        $acquired_at: now,
        $heartbeat_at: now,
        $expires_at: expiresAt,
        $version_at_claim: taskRow.version,
      });
    } catch (err) {
      // A UNIQUE violation on idx_task_leases_one_active means another writer won the race between
      // our SELECT above and this INSERT (should not happen under an .immediate() transaction, but
      // handled defensively) -- map it to LeaseHeldError, never surface the raw SQLite error.
      if (err instanceof Error && /idx_task_leases_one_active/i.test(err.message)) {
        const winner = activeLeaseFor(db, taskId);
        if (winner) throw new LeaseHeldError(taskId, winner.id, winner.expiresAt);
      }
      throw err;
    }

    insertEvent(db, "lease.claim", taskId, { lease_id: id, ttl_ms: ttlMs, version_at_claim: taskRow.version }, ctx);

    const lease: TaskLease = {
      id,
      taskId,
      principalId,
      acquiredAt: now,
      heartbeatAt: now,
      expiresAt,
      releasedAt: null,
      versionAtClaim: taskRow.version,
    };
    return { lease, rawToken };
  });
}

export function heartbeatLease(
  db: Database,
  leaseId: string,
  ctx: RequestContext,
  rawToken: string,
  opts?: { ttlMs?: number }
): TaskLease {
  const tx = db.transaction((): TaskLease => {
    const row = db.query("SELECT * FROM task_leases WHERE id=?").get(leaseId) as TaskLeaseRow | null;
    if (!row) throw new LeaseInvalidError("lease_not_found", leaseId);
    const lease = rowToLease(row);

    // FIX M5: ownership check BEFORE released/expired checks -- both are meaningful denials, but
    // ownership is applied first, consistently with release/abandon below.
    assertLeaseOwner(db, lease, ctx, rawToken);
    requireCurrentTaskZone(db, lease.taskId, ctx);

    if (lease.releasedAt !== null) throw new LeaseInvalidError("lease_released", leaseId);
    const now = nowIso();
    if (lease.expiresAt <= now) throw new LeaseInvalidError("lease_expired", leaseId); // terminal, no resurrection

    const requestedTtl = opts?.ttlMs ?? leaseTtlMs();
    const cappedTtl = Math.min(requestedTtl, MAX_LEASE_EXTENSION_MS);
    const newExpiresAt = new Date(Date.now() + cappedTtl).toISOString();

    const info = db
      .query("UPDATE task_leases SET heartbeat_at=$now, expires_at=$expires_at WHERE id=$id AND released_at IS NULL AND expires_at>$now")
      .run({ $now: now, $expires_at: newExpiresAt, $id: leaseId });

    if (info.changes === 0) {
      // FIX F2 pattern (Phase 4): don't fabricate an error -- re-read to report what's actually
      // true now rather than assuming which check would have failed.
      const after = db.query("SELECT * FROM task_leases WHERE id=?").get(leaseId) as TaskLeaseRow | null;
      if (!after) throw new LeaseInvalidError("lease_not_found", leaseId);
      const afterLease = rowToLease(after);
      if (afterLease.releasedAt !== null) throw new LeaseInvalidError("lease_released", leaseId);
      throw new LeaseInvalidError("lease_expired", leaseId);
    }

    // No event emitted for a heartbeat -- high-frequency, low-value operation (matches the recent
    // papercut-fix precedent and Phase 3's principle of not logging every such call).
    return { ...lease, heartbeatAt: now, expiresAt: newExpiresAt };
  });
  return tx.immediate();
}

// FIX M6: release vs abandon are otherwise identical -- they differ only in event type and in
// abandon accepting an optional `reason` recorded in the event detail. Neither mutates task status.
// Both are idempotent (already-released -> success, no released_at overwrite) but per FIX M5,
// ownership is checked FIRST, before the idempotent-already-released short-circuit. Both ALSO
// succeed on an EXPIRED lease (unlike heartbeat) -- releasing/abandoning an expired lease is just
// cleanup, no reason to reject it.
function finalizeLease(
  db: Database,
  leaseId: string,
  ctx: RequestContext,
  rawToken: string,
  eventType: "lease.release" | "lease.abandon",
  reason?: string
): TaskLease {
  const tx = db.transaction((): TaskLease => {
    const row = db.query("SELECT * FROM task_leases WHERE id=?").get(leaseId) as TaskLeaseRow | null;
    if (!row) throw new LeaseInvalidError("lease_not_found", leaseId);
    const lease = rowToLease(row);

    assertLeaseOwner(db, lease, ctx, rawToken); // FIX M5: ownership BEFORE the idempotent check below
    requireCurrentTaskZone(db, lease.taskId, ctx);

    if (lease.releasedAt !== null) return lease; // idempotent no-op, never overwrite released_at

    const now = nowIso();
    db.query("UPDATE task_leases SET released_at=$now WHERE id=$id AND released_at IS NULL").run({
      $now: now,
      $id: leaseId,
    });
    const detail: Record<string, unknown> = { lease_id: leaseId };
    if (eventType === "lease.abandon") detail.reason = reason ?? null;
    insertEvent(db, eventType, lease.taskId, detail, ctx);
    return { ...lease, releasedAt: now };
  });
  return tx.immediate();
}

export function releaseLease(db: Database, leaseId: string, ctx: RequestContext, rawToken: string): TaskLease {
  return finalizeLease(db, leaseId, ctx, rawToken, "lease.release");
}

export function abandonLease(db: Database, leaseId: string, ctx: RequestContext, rawToken: string, reason?: string): TaskLease {
  return finalizeLease(db, leaseId, ctx, rawToken, "lease.abandon", reason);
}

// Admin override: bypasses assertLeaseOwner entirely. The CALLER (the HTTP route handler, or the
// `aiqa lease force-release` CLI command) is responsible for the admin:policies scope check --
// this function itself does not check scope, matching how other core functions leave HTTP-layer
// concerns at the HTTP layer rather than reinventing an auth check in core.
export function forceReleaseLease(db: Database, leaseId: string, ctx: RequestContext, reason: string): TaskLease {
  if (!reason || reason.trim().length === 0) throw new Error("reason is required for a force-release");
  const tx = db.transaction((): TaskLease => {
    const row = db.query("SELECT * FROM task_leases WHERE id=?").get(leaseId) as TaskLeaseRow | null;
    if (!row) throw new LeaseInvalidError("lease_not_found", leaseId);
    const lease = rowToLease(row);
    if (lease.releasedAt !== null) return lease; // idempotent, matching release/abandon's tolerant style

    const now = nowIso();
    db.query("UPDATE task_leases SET released_at=$now WHERE id=$id AND released_at IS NULL").run({
      $now: now,
      $id: leaseId,
    });
    insertEvent(
      db,
      "lease.admin_release",
      lease.taskId,
      { lease_id: leaseId, previous_principal_id: lease.principalId, reason },
      ctx
    );
    return { ...lease, releasedAt: now };
  });
  return tx.immediate();
}

export function listLeases(db: Database, opts?: { taskId?: string; activeOnly?: boolean }): TaskLease[] {
  const clauses: string[] = [];
  const params: Record<string, string> = {};
  if (opts?.taskId) {
    clauses.push("task_id=$task_id");
    params.$task_id = opts.taskId;
  }
  if (opts?.activeOnly) {
    clauses.push("released_at IS NULL AND expires_at > $now");
    params.$now = nowIso();
  }
  const sql = `SELECT * FROM task_leases${clauses.length ? ` WHERE ${clauses.join(" AND ")}` : ""} ORDER BY seq`;
  const rows = db.query(sql).all(params) as TaskLeaseRow[];
  return rows.map(rowToLease);
}

// The in_progress transition gate (Section 4): called from runMove() only (single funnel for
// non-done transitions). A task with no lease at all is always allowed (backward-compat hinge --
// most tasks never acquire a lease). A task with an active lease requires the caller to prove
// ownership (ctx + rawLeaseToken) or the move is rejected with an actionable message.
//
// Honesty note (FIX F1/F2): `aiqa next` does NOT consult task_leases at all -- it can still hand
// out a leased task if that task hasn't moved to `in_progress` yet. This gate is the fail-closed
// BACKSTOP at the actual in_progress transition, not a guarantee that `next` and leases never
// overlap. Import also invokes this gate without a token, so active leases block its transitions.
export function leaseTransitionProblems(
  db: Database,
  taskId: string,
  fromStatus: string,
  toStatus: string,
  opts: { ctx?: RequestContext; rawLeaseToken?: string }
): string[] {
  if (toStatus !== "in_progress" && fromStatus !== "in_progress") return [];
  const lease = activeLeaseFor(db, taskId);
  if (!lease) return []; // no lease at all -> allowed, backward-compat hinge
  if (!opts.ctx || !opts.rawLeaseToken) {
    return [`${taskId} is leased by another principal until ${lease.expiresAt}; provide the lease token or wait for it to expire`];
  }
  try {
    assertLeaseOwner(db, lease, opts.ctx, opts.rawLeaseToken);
    return [];
  } catch {
    return [`${taskId} is leased until ${lease.expiresAt}; heartbeat/release that lease (aiqa lease release ${lease.id}) or wait for it to expire`];
  }
}
