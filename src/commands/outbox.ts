import { localHumanContext, requireScope, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import {
  listOutbox,
  NOOP_OUTBOX_ADAPTER,
  publishOutbox,
  pruneOutbox,
  retryOutbox,
  type OutboxRecord,
} from "../core/outbox";

export function runOutboxList(
  opts: { pending?: boolean } = {},
  ctx: RequestContext = localHumanContext()
): OutboxRecord[] {
  requireScope(ctx, "task:read");
  return listOutbox(getDb(), opts);
}

export function runOutboxPublish(
  opts: { limit?: number } = {},
  ctx: RequestContext = localHumanContext()
): Promise<{ claimed: number; published: number; failed: number }> {
  requireScope(ctx, "admin:policies");
  return publishOutbox(getDb(), NOOP_OUTBOX_ADAPTER, opts);
}

export function runOutboxRetry(id: string, ctx: RequestContext = localHumanContext()): OutboxRecord {
  requireScope(ctx, "admin:policies");
  return retryOutbox(getDb(), id);
}

export function runOutboxPrune(
  opts: { olderThanDays?: number } = {},
  ctx: RequestContext = localHumanContext()
): number {
  requireScope(ctx, "admin:policies");
  return pruneOutbox(getDb(), opts);
}
