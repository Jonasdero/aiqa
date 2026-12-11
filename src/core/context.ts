import crypto from "node:crypto";
import { getDb } from "./db";

// Phase 3 (docs/architecture/agent-work-ledger-plan.md Section 3): RequestContext is the shared
// shape every mutating call path resolves to before a scope/zone check. See src/core/principals.ts
// for how a principal token resolves into one; localHumanContext() below is the local-CLI/direct-DB
// trust-zone equivalent for callers that never authenticate a token.

export type PrincipalType = "human" | "agent" | "service";

// Coarse-grained scopes checked at the command-dispatch layer (not scattered through store.ts —
// see Section 5). Phase 3 only enforces `lease:claim` (aiqa next's claim path) and the two
// `admin:*` scopes (the new `aiqa principal` CLI); every other scope here is reserved vocabulary
// for later phases (see the phase 13 route map) and is not yet checked anywhere.
export const SCOPES = [
  "task:read",
  "task:create",
  "task:update",
  "task:transition",
  "task:delete",
  "lease:claim",
  "lease:heartbeat",
  "evidence:write",
  "verification:write",
  "review:submit",
  "project:read",
  "project:write",
  "admin:principals",
  "admin:tokens",
  "admin:policies",
] as const;
export type Scope = (typeof SCOPES)[number];

export function isScope(value: string): value is Scope {
  return (SCOPES as readonly string[]).includes(value);
}

// Task placement zone (Section 6, "task placement zone" — distinct from the caller trust zone
// below): a free-text label on a task (tasks.zone) gated by a token's `zones` allow-list.
export const ZONE_WILDCARD = "*";
export const DEFAULT_ZONE = "local";
// Quarantine zone for tasks restored from Markdown alone, where the projection carries no zone.
// No restricted token is meant to hold it; wildcard principals still see it. Reassign with `aiqa zone set`.
export const RECOVERED_ZONE = "recovered";

// Phase 10 (commit 4): the trust-zone vocabulary a task's `zone` column may hold. The operator sets
// it once per process with AIQA_ZONES (comma-separated lowercase slugs); EXAMPLE_ZONES apply when it
// is unset. It is read from the process environment, which Bun also fills from a `.env` file in the
// working directory, so treat the list as vocabulary, not a security control. A listed zone grants
// nothing by itself: token zone grants (requireZone) still gate every placement. DEFAULT_ZONE and RECOVERED_ZONE are always
// present because the store depends on them. A zone that a task in the database already holds stays
// valid even when it is not listed, so omitting AIQA_ZONES never strands existing tasks.
export const EXAMPLE_ZONES = ["personal", "finance", "ops", "team-a", "team-b"] as const;
const ZONE_SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function parseZones(raw: string | undefined): readonly string[] {
  const listed = raw?.trim() ? raw.split(",").map((z) => z.trim()).filter(Boolean) : EXAMPLE_ZONES;
  for (const zone of listed) {
    if (!ZONE_SLUG.test(zone)) throw new Error(`AIQA_ZONES: invalid zone "${zone}" (expected a lowercase slug such as team-a)`);
  }
  return [...new Set([DEFAULT_ZONE, ...listed, RECOVERED_ZONE])];
}

export const ZONES = parseZones(process.env.AIQA_ZONES);

// Membership check for a task's placement zone. Deliberately DISTINCT from ZONE_WILDCARD ("*"):
// the wildcard is a TOKEN GRANT ("this principal may place/move a task into any zone"), never a
// value a task's own `zone` column may hold -- a task must always be placed in one concrete zone.
// Conflating the two would let a hand-crafted "zone: *" land in the tasks table and then match
// zoneAllowed() against literally everything downstream by definition rather than by grant, which
// is exactly the confusion keeping ZONES and ZONE_WILDCARD as two separate concepts prevents.
// A zone outside ZONES is valid only while some task already holds it. `inUse` replaces the DB
// lookup for callers (migrate --force) that have already deleted the rows the zones came from.
export function isValidZone(z: string, inUse?: ReadonlySet<string>): boolean {
  if (ZONES.includes(z)) return true;
  if (!ZONE_SLUG.test(z)) return false;
  return inUse ? inUse.has(z) : getDb().query("SELECT 1 FROM tasks WHERE zone = ? LIMIT 1").get(z) !== null;
}

export interface RequestContext {
  readonly requestId: string;
  readonly principalId: string | null;
  readonly actor: string | null;
  readonly principalType: PrincipalType;
  readonly scopes: readonly Scope[];
  readonly zones: readonly string[];
  readonly idempotencyKey?: string;
}

export class AuthorizationError extends Error {
  readonly code: "missing_scope" | "forbidden_zone";
  readonly detail: string;

  constructor(code: "missing_scope" | "forbidden_zone", detail: string) {
    // `detail` must contain ONLY the scope/zone string, never a principal id, name, or token
    // value -- callers pass exactly a Scope or a zone label here, nothing derived from the
    // RequestContext itself.
    const message = code === "missing_scope" ? `missing scope ${detail}` : `zone "${detail}" is not allowed for this principal`;
    super(message);
    this.code = code;
    this.detail = detail;
  }
}

export function hasScope(ctx: RequestContext, scope: Scope): boolean {
  return ctx.scopes.includes(scope);
}

export function requireScope(ctx: RequestContext, scope: Scope): void {
  if (!hasScope(ctx, scope)) throw new AuthorizationError("missing_scope", scope);
}

// Fail-closed: an empty zones array allows nothing, not everything -- a principal token minted
// with no zones is scoped out of every task placement zone until explicitly granted one (or the
// wildcard).
export function zoneAllowed(ctx: RequestContext, zone: string): boolean {
  return ctx.zones.includes(ZONE_WILDCARD) || ctx.zones.includes(zone);
}

export function requireZone(ctx: RequestContext, zone: string): void {
  if (!zoneAllowed(ctx, zone)) throw new AuthorizationError("forbidden_zone", zone);
}

// FIX F3: fail-open only for an EXPLICIT off-value; anything else (including "true"/"yes"/"on"/
// garbage) means service mode IS considered enabled. A single named predicate so future phases
// (service mode itself, phase 5) have one obvious thing to satisfy rather than re-deriving this
// env parse ad hoc at each call site.
const SERVICE_MODE_OFF = new Set(["", "0", "false", "no", "off"]);
export function serviceModeEnabled(): boolean {
  const raw = (process.env.AIQA_SERVICE_MODE ?? "").trim().toLowerCase();
  return !SERVICE_MODE_OFF.has(raw);
}

// FIX F11: deliberately NOT a generic Partial<RequestContext> spread -- an override of
// `scopes: undefined` would compile and produce a context where hasScope()/requireScope() throws
// instead of denying (`ctx.scopes.includes` on undefined would throw, masking a real
// authorization decision behind a crash). Narrowed to only the fields Phase 3's one real caller
// (src/commands/next.ts) legitimately needs to vary.
export function localHumanContext(overrides?: { actor?: string | null; requestId?: string }): RequestContext {
  if (serviceModeEnabled()) {
    throw new Error("localHumanContext() is not available in service mode: resolve a principal token instead.");
  }
  return {
    requestId: overrides?.requestId ?? crypto.randomUUID(),
    principalId: null,
    actor: overrides?.actor ?? (process.env.AIQA_ACTOR || process.env.AIQA_SESSION_ID || null),
    principalType: "human",
    scopes: SCOPES,
    zones: [ZONE_WILDCARD],
  };
}
