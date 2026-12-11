import { localHumanContext, requireScope, type RequestContext } from "../core/context";
import { withMutationLock } from "../core/lock";
import type { TaskPolicy } from "../core/policy";
import { getTaskPolicy, setTaskPolicy } from "../core/store";

// `aiqa policy set <task-id> [--<flag>[=true|false]] ...` and `aiqa policy show <task-id>`.
// Scoped `admin:policies`, matching runLeaseForceRelease's precedent (src/commands/lease.ts) for the
// same scope.
//
// Phase 9: `patch` generalizes the Phase 8 signature from one boolean to a partial TaskPolicy, with
// PARTIAL OVERLAY semantics owned by setTaskPolicy (only the flags passed change). A bare `boolean`
// is STILL accepted and means `{ requireIndependentReviewer: <boolean> }` -- that is the exact call
// shape test/commands/done.independent-review.test.ts uses, and this phase's contract is that that
// file needs zero edits.
export function runPolicySet(
  taskId: string,
  patch: boolean | Partial<TaskPolicy>,
  ctx: RequestContext = localHumanContext()
): TaskPolicy {
  requireScope(ctx, "admin:policies");
  const resolved = typeof patch === "boolean" ? { requireIndependentReviewer: patch } : patch;
  return withMutationLock(() => setTaskPolicy(taskId, resolved));
}

// Read-only, but still `admin:policies`-scoped: this is the policy-administration surface, and the
// resolved policy (a stored row vs. LEGACY_POLICY) is exactly what an operator debugging a blocked
// `aiqa done` needs to inspect. With seven flags there is otherwise no way to see or test the
// resolved policy at all.
export function runPolicyShow(taskId: string, ctx: RequestContext = localHumanContext()): TaskPolicy {
  requireScope(ctx, "admin:policies");
  return getTaskPolicy(taskId);
}
