import type { Database } from "bun:sqlite";
import { nowIso } from "./task";
import { redactString, redactValue } from "./redact";

export const OUTBOX_EVENT_TYPES = [
  "task.created",
  "task.ready_for_ai",
  "task.claimed",
  "task.lease_expired",
  "attempt.started",
  "attempt.completed",
  "review.completed",
  "task.blocked",
  "task.completed",
] as const;
export type OutboxEventType = (typeof OUTBOX_EVENT_TYPES)[number];

export type OutboxAggregateType = "task" | "attempt" | "lease" | "review";
export type OutboxPayloadValue = string | number | boolean | null;
export type OutboxPayload = Record<string, OutboxPayloadValue>;

export interface OutboxRecord {
  id: string;
  seq: number;
  eventType: OutboxEventType;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  payload: string;
  idempotencyKey: string;
  attempts: number;
  availableAt: string;
  publishedAt: string | null;
  lastError: string | null;
  createdAt: string;
}

type OutboxRow = {
  id: string;
  seq: number;
  event_type: OutboxEventType;
  aggregate_type: OutboxAggregateType;
  aggregate_id: string;
  payload: string;
  idempotency_key: string;
  attempts: number;
  available_at: string;
  published_at: string | null;
  last_error: string | null;
  created_at: string;
};

export interface EnqueueOutboxInput {
  eventType: OutboxEventType;
  aggregateType: OutboxAggregateType;
  aggregateId: string;
  payload: OutboxPayload;
  /** Stable occurrence discriminator, not a random request id. */
  discriminator: string;
  createdAt?: string;
}

export class DuplicateOutboxError extends Error {
  readonly code = "outbox_duplicate" as const;

  constructor(idempotencyKey: string) {
    super(`Outbox event already exists for idempotency key ${idempotencyKey}`);
    this.name = "DuplicateOutboxError";
  }
}

export class OutboxInFlightError extends Error {
  readonly code = "outbox_in_flight" as const;

  constructor(id: string) {
    super(`Outbox row is currently in flight: ${id}`);
    this.name = "OutboxInFlightError";
  }
}

function rowToOutbox(row: OutboxRow): OutboxRecord {
  return {
    id: row.id,
    seq: row.seq,
    eventType: row.event_type,
    aggregateType: row.aggregate_type,
    aggregateId: row.aggregate_id,
    payload: row.payload,
    idempotencyKey: row.idempotency_key,
    attempts: row.attempts,
    availableAt: row.available_at,
    publishedAt: row.published_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function assertPayload(payload: OutboxPayload): void {
  for (const [key, value] of Object.entries(payload)) {
    if (!/^[a-z][a-z0-9_]*$/.test(key)) throw new Error(`outbox payload key is invalid: ${key}`);
    if (/token|finding|url|metadata|body|detail|summary|reason|output/i.test(key)) {
      throw new Error(`outbox payload field is not metadata-only: ${key}`);
    }
    if (typeof value === "string" && value.length > 256) {
      throw new Error(`outbox payload value is too long: ${key}`);
    }
  }
}

// The key is deterministic by event type, aggregate, and occurrence discriminator. Callers use a
// task version, generated attempt/review/lease id, or stable creation marker as the discriminator,
// so duplicate inserts are rejected while later occurrences remain distinct.
function idempotencyKey(input: EnqueueOutboxInput): string {
  return `${input.eventType}:${input.aggregateType}:${input.aggregateId}:${input.discriminator}`;
}

export function enqueueOutbox(db: Database, input: EnqueueOutboxInput): OutboxRecord {
  assertPayload(input.payload);
  const key = idempotencyKey(input);
  const existing = db.query("SELECT * FROM outbox WHERE idempotency_key=?").get(key) as OutboxRow | null;
  if (existing) throw new DuplicateOutboxError(key);

  const { maxSeq } = db.query("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM outbox").get() as { maxSeq: number };
  const seq = maxSeq + 1;
  const createdAt = input.createdAt ?? nowIso();
  const id = `OUT-${String(seq).padStart(6, "0")}`;
  const payload = JSON.stringify(redactValue(input.payload));
  try {
    db.query(
      `INSERT INTO outbox
        (id,seq,event_type,aggregate_type,aggregate_id,payload,idempotency_key,available_at,published_at,last_error,created_at)
       VALUES ($id,$seq,$event_type,$aggregate_type,$aggregate_id,$payload,$idempotency_key,$available_at,NULL,NULL,$created_at)`
    ).run({
      $id: id,
      $seq: seq,
      $event_type: input.eventType,
      $aggregate_type: input.aggregateType,
      $aggregate_id: input.aggregateId,
      $payload: payload,
      $idempotency_key: key,
      $available_at: createdAt,
      $created_at: createdAt,
    });
  } catch (error) {
    const duplicate = db.query("SELECT * FROM outbox WHERE idempotency_key=?").get(key) as OutboxRow | null;
    if (duplicate || (error instanceof Error && /UNIQUE constraint failed: outbox/i.test(error.message))) {
      throw new DuplicateOutboxError(key);
    }
    throw error;
  }
  return rowToOutbox(db.query("SELECT * FROM outbox WHERE id=?").get(id) as OutboxRow);
}

export function listOutbox(db: Database, opts: { pending?: boolean } = {}): OutboxRecord[] {
  const where = opts.pending ? " WHERE published_at IS NULL" : "";
  return (db.query(`SELECT * FROM outbox${where} ORDER BY seq`).all() as OutboxRow[]).map(rowToOutbox);
}

export interface OutboxAdapter {
  publish(event: OutboxRecord): void | Promise<void>;
}

export const NOOP_OUTBOX_ADAPTER: OutboxAdapter = { publish: () => {} };

export const OUTBOX_MAX_ERROR_LENGTH = 1000;
export const OUTBOX_BACKOFF_BASE_MS = 1_000;
export const OUTBOX_BACKOFF_MAX_MS = 60 * 60 * 1_000;
export const OUTBOX_CLAIM_LEASE_MS = 60 * 60 * 1_000;
export const OUTBOX_RETENTION_DAYS = 30;

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return redactString(message).slice(0, OUTBOX_MAX_ERROR_LENGTH);
}

function addMs(iso: string, ms: number): string {
  return new Date(Date.parse(iso) + ms).toISOString();
}

function backoffMs(attempts: number): number {
  return Math.min(OUTBOX_BACKOFF_MAX_MS, OUTBOX_BACKOFF_BASE_MS * 2 ** Math.max(0, attempts - 1));
}

function claimDue(db: Database, limit: number, now: string): OutboxRecord[] {
  const tx = db.transaction((): OutboxRecord[] => {
    const candidates = db
      .query("SELECT * FROM outbox WHERE published_at IS NULL AND available_at <= ? ORDER BY seq LIMIT ?")
      .all(now, limit) as OutboxRow[];
    const claimed: OutboxRecord[] = [];
    const claimedUntil = addMs(now, OUTBOX_CLAIM_LEASE_MS);
    for (const candidate of candidates) {
      const info = db
        .query("UPDATE outbox SET available_at=? WHERE id=? AND published_at IS NULL AND available_at <= ?")
        .run(claimedUntil, candidate.id, now);
      if (info.changes > 0) claimed.push(rowToOutbox({ ...candidate, available_at: claimedUntil }));
    }
    return claimed;
  });
  return tx.immediate();
}

export interface PublishOutboxOptions {
  limit?: number;
  now?: string;
}

export async function publishOutbox(
  db: Database,
  adapter: OutboxAdapter,
  opts: PublishOutboxOptions = {}
): Promise<{ claimed: number; published: number; failed: number }> {
  const limit = opts.limit ?? 10;
  if (!Number.isInteger(limit) || limit < 1) throw new Error("outbox publish limit must be a positive integer");
  const now = opts.now ?? nowIso();
  const rows = claimDue(db, limit, now);
  let published = 0;
  let failed = 0;
  for (const row of rows) {
    try {
      await adapter.publish(row);
      const tx = db.transaction(() => {
        db.query("UPDATE outbox SET published_at=?, last_error=NULL WHERE id=? AND published_at IS NULL").run(now, row.id);
      });
      tx.immediate();
      published++;
    } catch (error) {
      const attempts = row.attempts + 1;
      const tx = db.transaction(() => {
        db.query("UPDATE outbox SET attempts=?, available_at=?, last_error=? WHERE id=? AND published_at IS NULL").run(
          attempts,
          addMs(now, backoffMs(attempts)),
          errorText(error),
          row.id
        );
      });
      tx.immediate();
      failed++;
    }
  }
  return { claimed: rows.length, published, failed };
}

export function retryOutbox(db: Database, id: string, now: string = nowIso()): OutboxRecord {
  const tx = db.transaction((): OutboxRecord => {
    const row = db.query("SELECT * FROM outbox WHERE id=?").get(id) as OutboxRow | null;
    if (!row) throw new Error(`Outbox row not found: ${id}`);
    if (row.published_at !== null) throw new Error(`Outbox row already published: ${id}`);
    // A future available_at with no recorded error is the durable claim lease. Refuse to reset it;
    // once the lease expires, the row is stale and can be reclaimed. Failed rows retain last_error
    // and remain explicitly retryable even when their backoff is in the future.
    if (row.last_error === null && row.available_at > now) throw new OutboxInFlightError(id);
    db.query("UPDATE outbox SET available_at=? WHERE id=? AND published_at IS NULL").run(now, id);
    return rowToOutbox({ ...row, available_at: now });
  });
  return tx.immediate();
}

export interface PruneOutboxOptions {
  olderThanDays?: number;
  now?: string;
}

// Cannot lower any id_counters row: this function only ever DELETEs from `outbox` and never touches
// `id_counters` at all -- the durable counters (db.ts, migration 008) no longer read the outbox
// once seeded, so pruning it can no longer reopen an id for reuse (see task-id-monotonic.test.ts's
// "outbox prune + events wipe" case).
export function pruneOutbox(db: Database, opts: PruneOutboxOptions = {}): number {
  const olderThanDays = opts.olderThanDays ?? OUTBOX_RETENTION_DAYS;
  if (!Number.isInteger(olderThanDays) || olderThanDays < 1) {
    throw new Error("outbox prune older-than-days must be a positive integer");
  }
  const now = opts.now ?? nowIso();
  const cutoff = new Date(Date.parse(now) - olderThanDays * 24 * 60 * 60 * 1_000).toISOString();
  const tx = db.transaction(() => {
    const result = db
      .query("DELETE FROM outbox WHERE published_at IS NOT NULL AND published_at < ?")
      .run(cutoff);
    return result.changes;
  });
  return tx.immediate();
}

