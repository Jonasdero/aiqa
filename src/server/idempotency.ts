import type { Database } from "bun:sqlite";
import type { RequestContext } from "../core/context";
import {
  beginIdempotent,
  completeIdempotent,
  IDEMPOTENCY_KEY_PATTERN,
  idempotencyTtlMs,
  pendingStaleMs,
} from "../core/idempotency";
import { resolvePrincipalId } from "../core/principals";
import { sha256Hex } from "../core/crypto";
import { redactValue } from "../core/redact";
import type { ApiResult } from "./api";

// Phase 7 (docs/architecture/agent-work-ledger-plan.md Section 9): the HTTP-facing half of
// idempotent mutation handling. src/core/idempotency.ts owns the DB-transaction primitives;
// this module owns reading the header, hashing the request, and mapping outcomes to ApiResult.

export function readIdempotencyKey(req: Request): string | null | "invalid" {
  const raw = req.headers.get("Idempotency-Key");
  if (raw === null) return null;
  if (!IDEMPOTENCY_KEY_PATTERN.test(raw)) return "invalid";
  return raw;
}

// Deterministic re-encoding of the query string: sorted by [key, value] so two byte-different-
// but-semantically-identical query strings (different param order) hash the same.
function canonicalQuery(params: URLSearchParams): string {
  const pairs = [...params.entries()].sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : av > bv ? 1 : 0) : ak < bk ? -1 : 1));
  return new URLSearchParams(pairs).toString();
}

// Retries must resend byte-identical bodies; a differently-serialized but semantically-same retry
// will 409 (idempotency_key_reuse) rather than silently replay a possibly-mismatched cached
// response -- fail loud beats silent wrong-replay.
export async function computeRequestHash(method: string, url: URL, bodyText: string): Promise<string> {
  return sha256Hex(`${method}\n${url.pathname}\n${canonicalQuery(url.searchParams)}\n${bodyText}`);
}

const TOKEN_MINT_OPERATION = "POST /api/v1/principals/:id/tokens";
const LEASE_CLAIM_OPERATION = "POST /api/v1/tasks/:id/claim";

type LeaseClaimReplayEntry = {
  body: unknown;
  expiresAt: number;
};

// The DB copy is intentionally sanitized; this process-local copy is the narrow caller-response
// exemption for a same-principal, same-operation, same-key, same-request-hash replay.
const leaseClaimReplayBodies = new Map<string, LeaseClaimReplayEntry>();
const MAX_LEASE_CLAIM_REPLAY_ENTRIES = 1024;

function sweepLeaseClaimReplays(now = Date.now()): void {
  for (const [identity, entry] of leaseClaimReplayBodies) {
    if (entry.expiresAt <= now) leaseClaimReplayBodies.delete(identity);
  }
}

function leaseClaimReplayIdentity(principalId: string, operation: string, key: string, requestHash: string): string {
  return JSON.stringify([principalId, operation, key, requestHash]);
}

function rememberLeaseClaimReplay(
  principalId: string,
  operation: string,
  key: string,
  requestHash: string,
  body: unknown
): void {
  const now = Date.now();
  sweepLeaseClaimReplays(now);
  // A claim that returns an existing lease id rotated its token: every earlier replay entry for that
  // lease now holds a dead token, so drop it (the replay then answers 409 lease_claim_replay_unavailable).
  const leaseId = (body as { leaseId?: unknown }).leaseId;
  if (typeof leaseId === "string") {
    for (const [identity, entry] of leaseClaimReplayBodies) {
      if ((entry.body as { leaseId?: unknown }).leaseId === leaseId) leaseClaimReplayBodies.delete(identity);
    }
  }
  while (leaseClaimReplayBodies.size >= MAX_LEASE_CLAIM_REPLAY_ENTRIES) {
    const oldest = leaseClaimReplayBodies.keys().next().value;
    if (typeof oldest !== "string") break;
    leaseClaimReplayBodies.delete(oldest);
  }
  leaseClaimReplayBodies.set(leaseClaimReplayIdentity(principalId, operation, key, requestHash), {
    body,
    expiresAt: now + idempotencyTtlMs(),
  });
}

function readLeaseClaimReplay(
  principalId: string,
  operation: string,
  key: string,
  requestHash: string
): unknown | undefined {
  sweepLeaseClaimReplays();
  const identity = leaseClaimReplayIdentity(principalId, operation, key, requestHash);
  const entry = leaseClaimReplayBodies.get(identity);
  if (!entry) return undefined;
  return entry.body;
}

export function __clearLeaseClaimReplaysForTests(): void {
  leaseClaimReplayBodies.clear();
}

function forgetLeaseClaimReplay(principalId: string, operation: string, key: string, requestHash: string): void {
  leaseClaimReplayBodies.delete(leaseClaimReplayIdentity(principalId, operation, key, requestHash));
}

function oneTimeSecretReplayBody(body: unknown): unknown {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return body;
  const metadata = { ...(body as Record<string, unknown>) };
  const hadSecret = "token" in metadata || "leaseToken" in metadata || "rawToken" in metadata;
  if (!hadSecret) return body;
  delete metadata.token;
  delete metadata.leaseToken;
  delete metadata.rawToken;
  return { ...metadata, secretShownOnce: true };
}

function leaseClaimReplayBody(body: unknown): unknown {
  return redactValue(body);
}

function cacheableBody(operation: string, body: unknown): unknown {
  if (operation === TOKEN_MINT_OPERATION) return oneTimeSecretReplayBody(body);
  if (operation === LEASE_CLAIM_OPERATION) return leaseClaimReplayBody(body);
  return body;
}

export async function withIdempotency(
  db: Database,
  ctx: RequestContext,
  operation: string,
  mode: "required" | "optional" | "off",
  req: Request,
  url: URL,
  run: () => Promise<ApiResult> | ApiResult,
  authorize?: (bodyText: string) => ApiResult | null
): Promise<ApiResult> {
  if (mode === "off") return run();

  const key = readIdempotencyKey(req);
  if (key === "invalid") {
    return { status: 400, json: { error: "Idempotency-Key header is malformed", code: "invalid_idempotency_key" } };
  }
  if (key === null) {
    if (mode === "required") {
      return { status: 400, json: { error: "Idempotency-Key header is required", code: "idempotency_key_required" } };
    }
    // mode === "optional": no key -> just run, write no record at all (Phase 4's absent-
    // data.version fail-open precedent).
    return run();
  }

  // Clone BEFORE handing `req` to run() -- read the clone, never consume the original request
  // stream.
  const bodyText = await req.clone().text();
  const hash = await computeRequestHash(req.method, url, bodyText);
  const denied = authorize?.(bodyText);
  if (denied) return denied;
  const outcome = beginIdempotent(db, ctx, operation, key, hash);

  if (outcome.kind === "busy") {
    return {
      status: 503,
      json: { error: "The idempotency store is temporarily busy; retry", code: "idempotency_store_busy" },
      headers: { "Retry-After": "1" },
    };
  }
  if (outcome.kind === "conflict") {
    return {
      status: 409,
      json: { error: "This Idempotency-Key was already used with a different request", code: "idempotency_key_reuse" },
    };
  }
  if (outcome.kind === "in_flight") {
    // Inside the stale window the first request may still be running: hint when to look again.
    // Past it the outcome will not resolve by itself, so send no Retry-After and say so.
    const row = db
      .query(
        "SELECT created_at FROM idempotency_records WHERE principal_id=$principal_id AND operation=$operation AND idempotency_key=$key"
      )
      .get({ $principal_id: resolvePrincipalId(db, ctx), $operation: operation, $key: key }) as
      | { created_at: string }
      | null;
    const createdAtMs = row ? new Date(row.created_at).getTime() : Date.now();
    const remainingMs = createdAtMs + pendingStaleMs() - Date.now();
    if (remainingMs <= 0) {
      return {
        status: 409,
        json: {
          error: "A request with this Idempotency-Key never reported its outcome and will not resolve on its own; do not retry this key, inspect the operation and use a new key if it did not apply",
          code: "idempotency_request_in_flight",
        },
      };
    }
    return {
      status: 409,
      json: {
        error: "A request with this Idempotency-Key is pending or its outcome is unknown; inspect the operation before retrying with a new key",
        code: "idempotency_request_in_flight",
      },
      headers: { "Retry-After": String(Math.max(1, Math.ceil(remainingMs / 1000))) },
    };
  }
  if (outcome.kind === "replay") {
    const principalId = resolvePrincipalId(db, ctx);
    const successfulLeaseClaim = operation === LEASE_CLAIM_OPERATION && outcome.status === 200;
    const leaseReplayBody = successfulLeaseClaim
      ? readLeaseClaimReplay(principalId, operation, key, hash)
      : undefined;
    if (successfulLeaseClaim && leaseReplayBody === undefined) {
      return {
        status: 409,
        json: {
          error: "Lease claim replay cannot return its one-time token after process restart; re-claim the lease with a new Idempotency-Key (only an authenticated service principal that holds the lease receives a new token, and the old token stops working; in local mode wait for the lease to expire or release it with `aiqa lease force-release`)",
          code: "lease_claim_replay_unavailable",
        },
      };
    }
    const replayBody = successfulLeaseClaim
      ? leaseReplayBody
      : cacheableBody(operation, outcome.body);
    return {
      status: outcome.status,
      json: replayBody,
      headers: { "Idempotency-Replayed": "true" },
    };
  }

  // outcome.kind === "execute"
  const principalId = resolvePrincipalId(db, ctx);
  let result: ApiResult;
  try {
    result = await run();
  } catch (err) {
    forgetLeaseClaimReplay(principalId, operation, key, hash);
    throw err;
  }

  if (result.bytes) {
    // No v1 mutating route returns bytes today, but guard anyway: never cache/complete a binary
    // response.
    forgetLeaseClaimReplay(principalId, operation, key, hash);
    return result;
  }

  const cachedBody = cacheableBody(operation, result.json);
  completeIdempotent(db, principalId, operation, key, result.status, cachedBody, outcome.createdAt);
  if (
    operation === LEASE_CLAIM_OPERATION &&
    result.status === 200 &&
    result.json !== undefined &&
    typeof result.json === "object" &&
    result.json !== null &&
    !Array.isArray(result.json) &&
    typeof (result.json as Record<string, unknown>).leaseToken === "string"
  ) {
    rememberLeaseClaimReplay(principalId, operation, key, hash, result.json);
  }
  return result;
}
