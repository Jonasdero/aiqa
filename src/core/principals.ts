import crypto from "node:crypto";
import type { Database } from "bun:sqlite";
import { isScope, isValidZone, ZONE_WILDCARD, ZONES, type PrincipalType, type RequestContext, type Scope } from "./context";
import { constantTimeEqual, sha256Hex } from "./crypto";
import { getDb } from "./db";
import { allocateWithRetry, insertEvent } from "./store";
import { nowIso } from "./task";

export const TOKEN_SCHEME = "aiqa_pat_";
export const TOKEN_PREFIX_LENGTH = 8;
export const MAX_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // FIX F2: 30 days

const LOCAL_OPERATOR_PRINCIPAL_NAME = "local-operator";

// Moved here from src/core/leases.ts (Phase 7, FIX-6/FIX-8): every caller that needs "the
// principal this RequestContext resolves to, falling back to the shared local-operator identity"
// needed the exact same lookup -- leases.ts had its own private copy, and idempotency.ts
// (src/core/idempotency.ts) needs the identical behavior for its own transaction. Consolidated
// into one exported function rather than a third private copy.
//
// FIX M4 (original leases.ts comment, preserved): looked up/created via a plain SELECT-then-INSERT
// INSIDE the caller's existing transaction, rather than calling createPrincipal() (which
// pre-checks the name and throws a non-retryable "already exists" error under a race, and nesting
// allocateWithRetry's own .immediate() transaction inside another transaction is a hazard). Every
// call site that can reach here does so either inside its own .immediate() transaction, or from
// underneath the caller's withMutationLock -- either way the RESERVED lock/cross-process file lock
// already held serializes this safely. Callers of resolvePrincipalId() below must uphold that same
// precondition: this must only be called INSIDE a transaction/lock the caller already holds.
function ensureLocalOperatorPrincipal(db: Database): string {
  const existing = db.query("SELECT id FROM principals WHERE name = ?").get(LOCAL_OPERATOR_PRINCIPAL_NAME) as
    | { id: string }
    | null;
  if (existing) return existing.id;
  const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM principals").get() as { m: number };
  const seq = m + 1;
  const id = `PRIN-${String(seq).padStart(4, "0")}`;
  const now = nowIso();
  db.query(
    `INSERT INTO principals (id, seq, name, type, disabled_at, created_at, updated_at)
     VALUES ($id,$seq,$name,'human',NULL,$created_at,$updated_at)`
  ).run({ $id: id, $seq: seq, $name: LOCAL_OPERATOR_PRINCIPAL_NAME, $created_at: now, $updated_at: now });
  return id;
}

// Shared "resolve a RequestContext to a real principal id" helper: a remote/authenticated caller
// already has ctx.principalId; a local caller (ctx.principalId === null) resolves onto the shared
// local-operator principal instead. MUST be called INSIDE the caller's own transaction/lock (see
// ensureLocalOperatorPrincipal's precondition above) -- never before it.
export function resolvePrincipalId(db: Database, ctx: RequestContext): string {
  return ctx.principalId ?? ensureLocalOperatorPrincipal(db);
}

export interface Principal {
  id: string;
  name: string;
  type: PrincipalType;
  disabledAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TokenRecord {
  id: string;
  principalId: string;
  tokenPrefix: string;
  scopes: Scope[];
  zones: string[];
  expiresAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

type PrincipalRow = {
  id: string;
  name: string;
  type: string;
  disabled_at: string | null;
  created_at: string;
  updated_at: string;
};

function rowToPrincipal(row: PrincipalRow): Principal {
  return {
    id: row.id,
    name: row.name,
    type: row.type as PrincipalType,
    disabledAt: row.disabled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type TokenRow = {
  id: string;
  principal_id: string;
  token_prefix: string;
  token_hash: string;
  scopes: string;
  zones: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
};

// Defensive parse of a token row's scopes/zones JSON columns (FIX F8): a hand-edited or corrupted
// row must never crash the caller. Returns null (not throw) on malformed JSON or a non-array
// shape; scopes are additionally filtered through isScope() so an unknown scope string can never
// reach a RequestContext.
function parseScopes(raw: string): Scope[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((s): s is Scope => typeof s === "string" && isScope(s));
}

// Phase 10 (commit 4): deliberately does NOT filter an unknown zone slug through, unlike
// parseScopes above. An unknown zone slug sitting in an already-stored token grants NOTHING: every
// task's own `zone` column is validated against ZONES on every write (createTask/setTaskZone), so
// there is no unknown zone value for a stray token entry to ever match against. Filtering here would
// therefore add no security -- and it would silently rewrite historical token records on read,
// which parseScopes' filter-at-read-time approach already accepts as a tradeoff for scopes but zones
// has no matching upside to justify it. mintToken (above) is what actually closes the hole, by
// rejecting an unknown slug before it can ever be stored.
function parseZones(raw: string): string[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  return parsed.filter((z): z is string => typeof z === "string");
}

function rowToTokenRecord(row: TokenRow, scopes: Scope[], zones: string[]): TokenRecord {
  return {
    id: row.id,
    principalId: row.principal_id,
    tokenPrefix: row.token_prefix,
    scopes,
    zones,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

export function createPrincipal(fields: { name: string; type: PrincipalType }): Principal {
  const db = getDb();
  try {
    return allocateWithRetry(db, (): Principal => {
      // FIX F10: pre-check for a duplicate name INSIDE the transaction and fail fast with a
      // readable error, rather than letting the UNIQUE constraint throw and retry 5x through
      // allocateWithRetry's collision matcher for an error that will never resolve on retry.
      const existing = db.query("SELECT 1 FROM principals WHERE name = ?").get(fields.name);
      if (existing) throw new Error(`Principal "${fields.name}" already exists`);

      const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM principals").get() as { m: number };
      const seq = m + 1;
      const id = `PRIN-${String(seq).padStart(4, "0")}`;
      const now = nowIso();
      db.query(
        `INSERT INTO principals (id, seq, name, type, disabled_at, created_at, updated_at)
         VALUES ($id,$seq,$name,$type,NULL,$created_at,$updated_at)`
      ).run({ $id: id, $seq: seq, $name: fields.name, $type: fields.type, $created_at: now, $updated_at: now });
      return { id, name: fields.name, type: fields.type, disabledAt: null, createdAt: now, updatedAt: now };
    });
  } finally {
    db.close();
  }
}

export function listPrincipals(): Principal[] {
  const db = getDb();
  try {
    const rows = db.query("SELECT * FROM principals ORDER BY seq").all() as PrincipalRow[];
    return rows.map(rowToPrincipal);
  } finally {
    db.close();
  }
}

export function getPrincipal(id: string): Principal | null {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM principals WHERE id = ?").get(id) as PrincipalRow | null;
    return row ? rowToPrincipal(row) : null;
  } finally {
    db.close();
  }
}

export function disablePrincipal(id: string, now: string = nowIso()): Principal {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM principals WHERE id = ?").get(id) as PrincipalRow | null;
    if (!row) throw new Error(`Principal not found: ${id}`);
    if (row.disabled_at) return rowToPrincipal(row);
    db.query("UPDATE principals SET disabled_at=$disabled_at, updated_at=$updated_at WHERE id=$id").run({
      $disabled_at: now,
      $updated_at: now,
      $id: id,
    });
    // FIX F-C: audit trail for principal.disable, metadata only (no token material -- there is
    // none here, but keeping the pattern consistent with mintToken/revokeToken).
    insertEvent(db, "principal.disable", null, { principal_id: id });
    return { ...rowToPrincipal(row), disabledAt: now, updatedAt: now };
  } finally {
    db.close();
  }
}

// FIX F1: shared prefix derivation so mint and auth can never drift.
function tokenPrefixOf(rawToken: string): string | null {
  if (!rawToken.startsWith(TOKEN_SCHEME)) return null;
  const secret = rawToken.slice(TOKEN_SCHEME.length);
  if (secret.length < TOKEN_PREFIX_LENGTH) return null;
  return secret.slice(0, TOKEN_PREFIX_LENGTH);
}

export function mintToken(fields: {
  principalId: string;
  scopes: Scope[];
  zones: string[];
  expiresAt: string;
}): { record: TokenRecord; rawToken: string } {
  for (const scope of fields.scopes) {
    if (!isScope(scope)) throw new Error(`Unknown scope: ${scope}`);
  }
  if (fields.zones.length === 0) throw new Error("zones must not be empty");
  if (fields.zones.some((zone) => zone.trim().length === 0)) throw new Error("zones must not contain an empty string");
  // Phase 10 (commit 4): reject an unknown zone slug AT MINT TIME -- this is the one place that
  // actually closes the hole. ZONE_WILDCARD ("*") remains accepted (it's a token GRANT, not a
  // ZONES member; see context.ts's isValidZone comment for why the two are kept distinct). Every
  // other entry must be a real ZONES member; parseZones (below) deliberately does NOT re-filter
  // this at read time (see its comment) -- mint time is the only enforcement point.
  for (const zone of fields.zones) {
    if (zone !== ZONE_WILDCARD && !isValidZone(zone)) {
      throw new Error(`Unknown zone: "${zone}". Must be "${ZONE_WILDCARD}" or one of: ${ZONES.join(", ")}, or a zone already in use`);
    }
  }

  // FIX F2: expiresAt is required, validated, and bounded to a 30-day maximum lifetime.
  const exp = new Date(fields.expiresAt);
  if (Number.isNaN(exp.getTime())) throw new Error("expiresAt must be a valid ISO-8601 timestamp");
  const expIso = exp.toISOString();
  if (expIso <= nowIso()) throw new Error("expiresAt must be in the future");
  if (exp.getTime() - Date.now() > MAX_TOKEN_TTL_MS) {
    throw new Error("expiresAt exceeds the 30-day maximum token lifetime");
  }

  const db = getDb();
  try {
    return allocateWithRetry(db, (): { record: TokenRecord; rawToken: string } => {
      // FIX F7: reject minting for a disabled principal, checked inside the same transaction as
      // the FK validation.
      const principal = db.query("SELECT id, disabled_at FROM principals WHERE id = ?").get(fields.principalId) as
        | { id: string; disabled_at: string | null }
        | null;
      if (!principal) throw new Error(`Principal not found: ${fields.principalId}`);
      if (principal.disabled_at) throw new Error(`Principal ${fields.principalId} is disabled`);

      // FIX F10 (mint variant): the raw token is generated INSIDE this callback, not before it --
      // a token_hash UNIQUE collision retries with a freshly generated token rather than retrying
      // the same doomed value 5x.
      const rawToken = TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
      const tokenPrefix = tokenPrefixOf(rawToken) as string; // TOKEN_SCHEME + 32 random bytes always yields a valid prefix
      const tokenHash = sha256Hex(rawToken);

      const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM principal_tokens").get() as { m: number };
      const seq = m + 1;
      const id = `PTOK-${String(seq).padStart(4, "0")}`;
      const createdAt = nowIso();

      db.query(
        `INSERT INTO principal_tokens (id, seq, principal_id, token_prefix, token_hash, scopes, zones, expires_at, revoked_at, created_at)
         VALUES ($id,$seq,$principal_id,$token_prefix,$token_hash,$scopes,$zones,$expires_at,NULL,$created_at)`
      ).run({
        $id: id,
        $seq: seq,
        $principal_id: fields.principalId,
        $token_prefix: tokenPrefix,
        $token_hash: tokenHash,
        $scopes: JSON.stringify(fields.scopes),
        $zones: JSON.stringify(fields.zones),
        $expires_at: expIso,
        $created_at: createdAt,
      });

      // FIX F-A: never rawToken, tokenHash, OR token_prefix in the event detail -- the prefix is
      // the literal first 8 chars of the raw secret, and this event later gets swept into
      // git-committed events.jsonl by the normal autoCommit path the next time any unrelated
      // command runs. token_id already uniquely identifies the row for audit purposes.
      insertEvent(db, "principal.token.mint", null, {
        principal_id: fields.principalId,
        token_id: id,
        scopes: fields.scopes,
        zones: fields.zones,
      });

      const record: TokenRecord = {
        id,
        principalId: fields.principalId,
        tokenPrefix,
        scopes: fields.scopes,
        zones: fields.zones,
        expiresAt: expIso,
        revokedAt: null,
        createdAt,
      };
      return { record, rawToken };
    });
  } finally {
    db.close();
  }
}

export function listTokens(principalId?: string): TokenRecord[] {
  const db = getDb();
  try {
    const rows = (
      principalId
        ? db.query("SELECT * FROM principal_tokens WHERE principal_id = ? ORDER BY seq").all(principalId)
        : db.query("SELECT * FROM principal_tokens ORDER BY seq").all()
    ) as TokenRow[];
    return rows.map((row) => rowToTokenRecord(row, parseScopes(row.scopes) ?? [], parseZones(row.zones) ?? []));
  } finally {
    db.close();
  }
}

export function revokeToken(tokenId: string, now: string = nowIso()): TokenRecord {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM principal_tokens WHERE id = ?").get(tokenId) as TokenRow | null;
    if (!row) throw new Error(`Token not found: ${tokenId}`);
    const scopes = parseScopes(row.scopes) ?? [];
    const zones = parseZones(row.zones) ?? [];
    // Re-revoking an already-revoked token is idempotent: never overwrite an existing revoked_at.
    if (row.revoked_at) return rowToTokenRecord(row, scopes, zones);
    db.query("UPDATE principal_tokens SET revoked_at=$revoked_at WHERE id=$id").run({
      $revoked_at: now,
      $id: tokenId,
    });
    // FIX F-C: audit trail for principal.token.revoke, metadata only -- per F-A, no token_prefix
    // (or any other token-material-adjacent field) in events either.
    insertEvent(db, "principal.token.revoke", null, { token_id: tokenId });
    return rowToTokenRecord({ ...row, revoked_at: now }, scopes, zones);
  } finally {
    db.close();
  }
}

export type TokenAuthResult =
  // `tokenId` identifies the principal_tokens row that authenticated -- server.ts's service-mode
  // session issuance (Phase 5) needs it to re-check this specific token's live revoked/expired
  // status on every subsequent session-authenticated request, since a session never stores the
  // raw token secret.
  | { ok: true; context: RequestContext; tokenId: string }
  | { ok: false; reason: "unknown_token" | "revoked" | "expired" | "principal_disabled" };

export function authenticateToken(rawToken: string, opts?: { now?: string; requestId?: string }): TokenAuthResult {
  // FIX F1: derive the prefix via the shared helper; a syntactically invalid token never reaches
  // the DB.
  const prefix = tokenPrefixOf(rawToken);
  if (!prefix) return { ok: false, reason: "unknown_token" };

  const db = getDb();
  try {
    const candidates = db.query("SELECT * FROM principal_tokens WHERE token_prefix = ?").all(prefix) as TokenRow[];
    const suppliedHash = sha256Hex(rawToken);
    const matched = candidates.find((row) => constantTimeEqual(row.token_hash, suppliedHash));
    if (!matched) return { ok: false, reason: "unknown_token" };

    const now = opts?.now ?? nowIso();

    const principal = db.query("SELECT id, name, type, disabled_at FROM principals WHERE id = ?").get(
      matched.principal_id
    ) as { id: string; name: string; type: string; disabled_at: string | null } | null;
    if (!principal) return { ok: false, reason: "unknown_token" };

    // Deterministic precedence for a token that is both expired AND belongs to a disabled
    // principal: revoked > expired > principal_disabled. Revocation is the most explicit,
    // deliberate signal (an operator acted on this specific token), so it's checked first;
    // expiry is a passive/automatic signal checked next; principal_disabled is the broadest,
    // least token-specific signal, checked last.
    if (matched.revoked_at) return { ok: false, reason: "revoked" };
    // FIX F-B: expires_at is a nullable column (migration 002's checksum is locked, so this can't
    // be fixed by making the column NOT NULL) -- treat a missing expiry as already-expired,
    // fail-closed, rather than letting a row with no recorded expiry authenticate forever.
    if (!matched.expires_at || matched.expires_at <= now) return { ok: false, reason: "expired" };
    if (principal.disabled_at) return { ok: false, reason: "principal_disabled" };

    // FIX F8: unknown scope strings are silently dropped, never reaching RequestContext.scopes.
    const scopes = parseScopes(matched.scopes) ?? [];
    const zones = parseZones(matched.zones) ?? [];

    const context: RequestContext = {
      requestId: opts?.requestId ?? crypto.randomUUID(),
      principalId: principal.id,
      actor: principal.name,
      principalType: principal.type as PrincipalType,
      scopes,
      zones,
    };
    return { ok: true, context, tokenId: matched.id };
  } finally {
    db.close();
  }
}

// Exposed for tests that need to assert the prefix derivation is exactly the one mint/auth share.
export const __internal = { tokenPrefixOf };
