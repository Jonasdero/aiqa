import { localHumanContext, requireScope, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import {
  abandonLease,
  claimTaskLease,
  forceReleaseLease,
  heartbeatLease,
  listLeases,
  releaseLease,
  type TaskLease,
} from "../core/leases";
import { withMutationLock } from "../core/lock";

// Every handler defaults `ctx` to the local-CLI trust zone (same default nextForRole/principal.ts's
// commands use) so bare `aiqa lease ...` keeps working unmodified for the single-operator CLI.

export function runLeaseAcquire(
  taskId: string,
  opts: { ttlMs?: number; ctx?: RequestContext } = {}
): { lease: TaskLease; rawToken: string } {
  const ctx = opts.ctx ?? localHumanContext();
  requireScope(ctx, "lease:claim");
  return withMutationLock(() => claimTaskLease(getDb(), taskId, ctx, opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : undefined));
}

function requireLeaseToken(token: string | undefined): string {
  if (!token) {
    throw new Error("A lease token is required: pass --token or set AIQA_LEASE_TOKEN.");
  }
  return token;
}

export function runLeaseHeartbeat(
  leaseId: string,
  opts: { token?: string; ttlMs?: number; ctx?: RequestContext } = {}
): TaskLease {
  const ctx = opts.ctx ?? localHumanContext();
  requireScope(ctx, "lease:heartbeat");
  const token = requireLeaseToken(opts.token);
  return withMutationLock(() =>
    heartbeatLease(getDb(), leaseId, ctx, token, opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : undefined)
  );
}

export function runLeaseRelease(leaseId: string, opts: { token?: string; ctx?: RequestContext } = {}): TaskLease {
  const ctx = opts.ctx ?? localHumanContext();
  requireScope(ctx, "lease:heartbeat");
  const token = requireLeaseToken(opts.token);
  return withMutationLock(() => releaseLease(getDb(), leaseId, ctx, token));
}

export function runLeaseAbandon(
  leaseId: string,
  opts: { token?: string; reason?: string; ctx?: RequestContext } = {}
): TaskLease {
  const ctx = opts.ctx ?? localHumanContext();
  requireScope(ctx, "lease:heartbeat");
  const token = requireLeaseToken(opts.token);
  return withMutationLock(() => abandonLease(getDb(), leaseId, ctx, token, opts.reason));
}

// FIX B3: local operator recovery escape hatch. A local-only operator has no way to force-release
// a stuck lease via HTTP (POST /api/v1/leases/:id/force-release is admin:policies-scoped, and
// deniesAdminViaSharedToken() correctly blocks local shared-token auth from ever reaching an
// admin:*-scoped /api/v1 route -- see api-v1.ts). Local CLI auth is trust zone 1 (same posture as
// `aiqa principal`, which already bypasses HTTP scope concerns entirely by operating directly via
// localHumanContext(), which grants admin:policies), so this closes the operator recovery gap
// without touching that HTTP-layer invariant.
export function runLeaseForceRelease(leaseId: string, reason: string, ctx: RequestContext = localHumanContext()): TaskLease {
  requireScope(ctx, "admin:policies");
  return withMutationLock(() => forceReleaseLease(getDb(), leaseId, ctx, reason));
}

export function runLeaseList(opts: { taskId?: string; activeOnly?: boolean } = {}): TaskLease[] {
  return listLeases(getDb(), opts);
}
