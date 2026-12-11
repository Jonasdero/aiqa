import { localHumanContext, requireScope, zoneAllowed, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { withMutationLock } from "../core/lock";
import {
  activeClaims,
  blockingDependencies,
  claimTask,
  progressAndBlocked,
  queryTasks,
  taskZoneOrNull,
  type DependencyStatus,
} from "../core/store";
import { comparePriority, nowIso, type TaskData } from "../core/task";
import { isRole, type Role } from "../core/roles";

const ROLE_STATUSES: Record<Role, readonly string[]> = {
  implementer: ["ready_for_ai", "manual_test_failed", "needs_regression"],
  tester: ["ready_for_manual_test"],
  reviewer: ["ready_for_final_review"],
};

// How long a task stays claimed (ineligible for a fresh `aiqa next`) before the claim expires and
// the task becomes eligible again, even if no one ever explicitly released it. 15 minutes: long
// enough that a caller who just received a task from `aiqa next` and is about to act on it (e.g.
// read it, start editing, run `aiqa move`) isn't immediately raced by a second concurrent `aiqa
// next` call for the same role — but short enough that a caller which crashed, was killed, or
// simply never followed through doesn't strand the task out of the pool for the rest of the day.
// This is only a short-lived "someone is about to look at this" reservation, not a long-running
// lock on the task itself — a caller that needs the task held longer moves its status instead
// (out of scope here; see QA-0048's out-of-scope note on task-selection ordering).
// Overridable via env (same test seam as AIQA_GIT_LOCK_WAIT_MS in src/core/lock.ts) so tests can
// exercise expiry in milliseconds, not minutes.
function claimTtlMs(): number {
  return Number(process.env.AIQA_CLAIM_TTL_MS) || 15 * 60 * 1000;
}

// Fallback claimant identity when no --session-id is supplied: distinguishes this OS process from
// any other concurrent `aiqa next` caller so its claim is at least attributable, even though the
// filtering logic below never needs claimant identity to match across calls (a claim blocks ANY
// caller until it expires, not just callers with a different session id).
function fallbackSessionId(): string {
  return `pid-${process.pid}`;
}

// Selects the next eligible task for `role` and claims it so a second concurrent (or immediately
// sequential) call for the same role doesn't get pointed at the same task — see claimTtlMs above
// for the expiry policy. The candidate SELECT and the claiming UPDATE are two separate DB
// connections/statements (queryTasks, then claimTask), so the pair is wrapped in withMutationLock —
// the same cross-process file lock every other read-modify-write command in this repo uses — to
// keep them one atomic logical operation instead of a TOCTOU gap between "picked" and "claimed".
export function nextForRole(
  role: string,
  filters: { project?: string; sessionId?: string; ctx?: RequestContext } = {}
): TaskData | null {
  if (!isRole(role)) throw new Error(`Invalid role: ${role}`);
  const eligible = ROLE_STATUSES[role];
  const sessionId = filters.sessionId ?? fallbackSessionId();
  // The only production caller of nextForRole (aiqa's `next` CLI command) never threads a
  // RequestContext through, so it defaults to the local-CLI/direct-DB trust zone here rather than
  // requiring every existing call site to pass one explicitly.
  const ctx = filters.ctx ?? localHumanContext();
  return withMutationLock(() => {
    // Scope + zone checks (FIX F5) happen here, at the command-dispatch layer, immediately before
    // claimTask -- claimTask itself performs no authorization, only the claim write + actor
    // attribution. requireScope throws AuthorizationError (not a silent false) when the scope is
    // missing.
    requireScope(ctx, "lease:claim");

    // A task with an unfinished dependency is not actually ready to hand out, regardless of its
    // own status being in the role's eligible set — filter it out here so `next` never claims a
    // blocked task. blockedCandidatesForRole (below) surfaces the same tasks + reasons for callers
    // that want to report *why* nothing was returned.
    //
    // blockedIds comes from progressAndBlocked()'s single whole-table aggregate query, not a
    // blockingDependencies() call per candidate: `t in blockedIds` and `blockingDependencies(t.id)
    // .length > 0` are the exact same predicate (an unfinished depends_on edge), so this is a pure
    // perf win, not a behavior change -- see blockingDependencies/computeProgressAndBlocked in
    // store.ts.
    const { blockedIds } = progressAndBlocked();
    const candidates = queryTasks(filters.project ? { project: filters.project } : {})
      .filter((t) => eligible.includes(t.status))
      .filter((t) => !blockedIds.has(t.id));
    if (candidates.length === 0) return null;
    candidates.sort(comparePriority);

    const now = nowIso();
    const claimed = activeClaims(candidates.map((t) => t.id), now);
    const until = new Date(Date.now() + claimTtlMs()).toISOString();
    const db = getDb();
    try {
      for (const candidate of candidates) {
        if (claimed.has(candidate.id)) continue;
        // FIX F6: taskZoneOrNull never throws on a missing task -- a candidate that vanished
        // between the SELECT above and here is treated as a failed claim, same as any other
        // disqualifying condition in this loop, not propagated as an exception.
        const zone = taskZoneOrNull(db, candidate.id);
        if (zone === null || !zoneAllowed(ctx, zone)) continue;
        // withMutationLock already serializes every `next` caller against every other, so this
        // claimTask call should always succeed here — but it's cheap to check the return value and
        // fall through to the next candidate defensively rather than assume the lock is airtight.
        if (claimTask(candidate.id, sessionId, until, now, ctx)) return candidate;
      }
      return null;
    } finally {
      db.close();
    }
  });
}

export type BlockedCandidate = { id: string; status: string; blockedBy: DependencyStatus[] };

// AIQA-0137: the --explain envelope for `aiqa next --explain --json`. The text mode has always
// explained a null result (blocked candidates + reasons); the JSON mode previously printed a bare
// `null` with no way to tell "nothing eligible" from "everything blocked". `resolvedTask` is the
// already-claimed task from the SAME nextForRole call (not re-run: re-claiming would race).
export type NextExplanation = {
  task: TaskData | null;
  reason: string | null;
  blockedBy: { id: string; status: string; blockedBy: DependencyStatus[] }[];
};

export function nextWithReason(
  role: string,
  opts: { project?: string; sessionId?: string; resolvedTask?: TaskData | null } = {}
): NextExplanation {
  const task = opts.resolvedTask ?? null;
  if (task) return { task, reason: null, blockedBy: [] };
  const eligible = ROLE_STATUSES[role as Role] ?? null;
  if (!eligible) throw new Error(`Invalid role: ${role}`);
  const pool = queryTasks(opts.project ? { project: opts.project } : {})
    .filter((t) => eligible.includes(t.status));
  if (pool.length === 0) {
    return { task: null, reason: `no eligible task for role ${role} in scope`, blockedBy: [] };
  }
  // Tasks exist at eligible statuses: explain what is blocking them (text mode's same reporting).
  const blocked = blockedCandidatesForRole(role, { project: opts.project });
  if (blocked.length > 0) {
    // Oracle F6 (round-1 v4 cluster): blocked.length > 0 only proves SOME eligible tasks are
    // dependency-blocked — claiming "all" was wrong whenever the rest are merely claimed or
    // zone-restricted. State the actual breakdown.
    const reason = blocked.length >= pool.length
      ? "all eligible tasks are blocked by unfinished dependencies"
      : `${blocked.length} of ${pool.length} eligible task(s) are blocked by unfinished dependencies; the rest are already claimed or zone-restricted`;
    return {
      task: null,
      reason,
      blockedBy: blocked,
    };
  }
  return {
    task: null,
    reason: "eligible tasks exist but none is claimable right now (all actively claimed or zone-restricted)",
    blockedBy: [],
  };
}

// Reports which of role's eligible-status tasks are currently blocked (and by what) — the
// reporting counterpart to nextForRole's silent filtering above. Used by cli.ts's `next` handler
// to explain a null result instead of just saying "nothing ready" when tasks exist but are blocked.
export function blockedCandidatesForRole(
  role: string,
  filters: { project?: string } = {}
): BlockedCandidate[] {
  if (!isRole(role)) throw new Error(`Invalid role: ${role}`);
  const eligible = ROLE_STATUSES[role];
  const { blockedIds } = progressAndBlocked();
  const candidates = queryTasks(filters.project ? { project: filters.project } : {})
    .filter((t) => eligible.includes(t.status));
  const result: BlockedCandidate[] = [];
  for (const candidate of candidates) {
    // Cheap membership check first (same aggregate as nextForRole above) -- the detail-fetching
    // blockingDependencies() call only runs for candidates already known to be blocked, turning
    // "one call per eligible candidate" into "one call per actually-blocked candidate".
    if (!blockedIds.has(candidate.id)) continue;
    const blockedBy = blockingDependencies(candidate.id);
    if (blockedBy.length > 0) result.push({ id: candidate.id, status: candidate.status, blockedBy });
  }
  return result;
}
