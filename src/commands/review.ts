import { localHumanContext, requireScope, requireZone, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { taskZoneOrNull } from "../core/store";
import { annotateReviewCurrency as coreAnnotateReviewCurrency, listReviews, submitReview, type ReviewRecord } from "../core/reviews";
import { withMutationLock } from "../core/lock";

// Matches src/commands/lease.ts's precedent exactly: every handler defaults `ctx` to the
// local-CLI trust zone so bare `aiqa review ...` keeps working unmodified for the single-operator
// CLI, and every handler resolves the task's placement zone (or throws not-found) before
// requireZone -- same shape as the claim route's HTTP-layer zone check in src/server/api-v1.ts.

function requireTaskZone(ctx: RequestContext, taskId: string): void {
  const zone = taskZoneOrNull(getDb(), taskId);
  if (zone === null) throw new Error(`Task not found: ${taskId}`);
  requireZone(ctx, zone);
}

export function runReviewSubmit(
  taskId: string,
  fields: { verdict: ReviewRecord["verdict"]; findings?: string },
  ctx: RequestContext = localHumanContext()
): ReviewRecord {
  requireScope(ctx, "review:submit");
  requireTaskZone(ctx, taskId);
  return withMutationLock(() => submitReview(getDb(), taskId, ctx, fields));
}

export function runReviewList(taskId: string, ctx: RequestContext = localHumanContext()): ReviewRecord[] {
  requireScope(ctx, "task:read");
  requireTaskZone(ctx, taskId);
  return listReviews(getDb(), taskId);
}

// CURRENT/STALE annotation, computed at list time -- visibility before `aiqa done`, matching
// src/commands/show.ts's renderAttemptsSection precedent. Delegates to core/reviews.ts's
// annotateReviewCurrency(), the single source of truth (see that function's comment).
export function annotateReviewCurrency(taskId: string, reviews: ReviewRecord[]): (ReviewRecord & { current: boolean })[] {
  return coreAnnotateReviewCurrency(getDb(), taskId, reviews);
}
