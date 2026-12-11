import { localHumanContext, requireScope, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { leaseTransitionProblems } from "../core/leases";
import { loadTask, updateTask } from "../core/store";
import { nowIso } from "../core/task";
import { isValidStatus } from "../core/status";
import { MOVE_FORBIDDEN_TARGETS } from "../core/workflow";
import { appendUnderHeading } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";

export interface RunMoveOptions {
  // `expectedVersion` is optional and additive (Phase 5's /api/v1 move route, see
  // src/server/api-v1.ts): when present it's threaded straight into the TaskData passed to
  // updateTask(), which already CAS-checks `data.version` against the row's current version and
  // throws VersionConflictError on a mismatch (Phase 4, src/core/store.ts). When absent, behavior
  // is unchanged -- updateTask() CASes against the just-loaded `data.version` as it always has,
  // which never conflicts with itself under this function's own mutation lock.
  expectedVersion?: number;
  // Phase 6 (docs/architecture/agent-work-ledger-plan.md Section 9): the in_progress lease gate's
  // ownership proof. Defaults to the local-CLI trust zone (same default nextForRole/next.ts use)
  // so bare `aiqa move` keeps working unmodified when the task carries no lease -- a task WITH an
  // active lease still rejects the move unless `leaseToken` also matches that lease.
  ctx?: RequestContext;
  leaseToken?: string;
  // Phase 10 (commit 3): admin escape hatch for a workflow edge the graph in core/workflow.ts
  // does not contain (e.g. jumping straight from a stalled review back into an unrelated stage).
  // Requires the admin:policies scope (checked below, BEFORE any mutation) -- same gate as
  // runLeaseForceRelease (src/commands/lease.ts). It lifts ONLY the workflow edge-graph check
  // inside updateTask(); it does NOT lift kind/status membership, isValidStatus, the
  // MOVE_FORBIDDEN_TARGETS fence below, the lease gate, or the CAS/version check -- all of those
  // stay fully enforced under --force.
  force?: boolean;
}

export function runMove(id: string, status: string, opts: RunMoveOptions = {}): void {
  if (!isValidStatus(status)) throw new Error(`Invalid status: ${status}`);
  // The fence: some statuses are never a valid plain-move destination because a dedicated command
  // already owns the side effects of landing there (see MOVE_FORBIDDEN_TARGETS's comment in
  // core/workflow.ts). This table replaces the single hardcoded `status === "done"` check that
  // used to live here -- `done`'s entry below reproduces that exact message so existing tests keep
  // passing. `--force` does NOT bypass this: it is a policy fence, not a workflow-graph edge.
  const forbiddenCommand = MOVE_FORBIDDEN_TARGETS[status];
  if (forbiddenCommand) {
    throw new Error(`Use \`${forbiddenCommand}\` instead of \`aiqa move ... ${status}\``);
  }

  const ctx = opts.ctx ?? localHumanContext();
  if (opts.force) {
    // Checked before any mutation (before withMutationLock is even entered), same posture as
    // runLeaseForceRelease: an unauthorized --force attempt must fail loudly and early, not
    // partway through a half-applied move.
    requireScope(ctx, "admin:policies");
  }

  withMutationLock(() => applyMove(id, status, opts, ctx));
}

// The move itself, for a caller that already holds the mutation lock (the lock is not reentrant).
export function applyMove(id: string, status: string, opts: RunMoveOptions, ctx: RequestContext): void {
  const db = getDb();
  const { data, body } = loadTask(id);
  // `id` may be a legacy alias; the lease table and the update key on the canonical id only.
  id = data.id;

  // Phase 6: the in_progress transition gate -- entering OR leaving in_progress while another
  // principal holds an active lease on this task is rejected unless the caller proves ownership.
  // A task with no lease at all sails through unchanged (backward-compat hinge). This runs FIRST,
  // ahead of updateTask()'s workflow edge-graph assert -- it is the security gate (proves WHO is
  // moving the task) and has the more actionable message; the edge-graph assert (WHETHER the
  // move is a legal transition at all) is a separate, orthogonal concern that updateTask() itself
  // enforces once this gate has already passed. --force does not touch this gate either.
  const leaseProblems = leaseTransitionProblems(db, id, data.status, status, { ctx, rawLeaseToken: opts.leaseToken });
  if (leaseProblems.length > 0) {
    throw new Error(`Cannot move ${id} to ${status}:\n- ${leaseProblems.join("\n- ")}`);
  }

  // Audit trail: a forced move is marked in both the event detail and the human-readable
  // History line, so `statusAfterHistoryEntry` (src/core/store.ts) has to recognize the
  // "(forced)" suffix too (see its widened regex) -- otherwise a forced move would silently drop
  // out of the cycle-time replay.
  const historyText = opts.force ? `moved to ${status} (forced)` : `moved to ${status}`;
  const updatedBody = appendUnderHeading(body, "## History", `- ${nowIso()}: ${historyText}`);
  updateTask(
    id,
    { ...data, status, ...(opts.expectedVersion !== undefined ? { version: opts.expectedVersion } : {}) },
    updatedBody,
    "move",
    { from: data.status, to: status, ...(opts.force ? { forced: true } : {}) },
    { ctx, ...(opts.force ? { forceTransition: true } : {}) }
  );
}
