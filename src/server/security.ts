import { constantTimeEqual } from "../core/crypto";
import { localHumanContext, SCOPES, ZONE_WILDCARD, type RequestContext } from "../core/context";
import { authenticateToken, getPrincipal, listTokens } from "../core/principals";
import type { ServerConfig } from "./service-mode";
import { readCookie, verifySession } from "./session";

// "::1" (IPv6 loopback) is included for completeness even though this server currently binds only
// to the IPv4 127.0.0.1 hostname (see src/server/server.ts `Bun.serve({ hostname: "127.0.0.1", ... })`).
const LOCAL_HOSTNAMES = new Set(["127.0.0.1", "localhost", "::1"]);

function splitHostPort(value: string): { hostname: string; port?: string } {
  if (value.startsWith("[")) {
    const closeIdx = value.indexOf("]");
    if (closeIdx !== -1) {
      const hostname = value.slice(1, closeIdx);
      const rest = value.slice(closeIdx + 1);
      return rest.startsWith(":") ? { hostname, port: rest.slice(1) } : { hostname };
    }
  }
  const idx = value.lastIndexOf(":");
  if (idx === -1) return { hostname: value };
  return { hostname: value.slice(0, idx), port: value.slice(idx + 1) };
}

// Default port implied by a URL's scheme when no explicit port is present (e.g. `http://127.0.0.1`
// means port 80). Neither default ever legitimately matches this local dev server, but computing it
// explicitly (rather than treating "no port" as a wildcard) keeps the comparison honest and makes the
// intent — same-origin per browser rules (scheme+host+port) — obvious at the call site.
function defaultPortForScheme(scheme: string): number {
  return scheme === "https:" ? 443 : 80;
}

// Defeats DNS-rebinding / cross-origin POSTs against the loopback-only, unauthenticated server: the
// Host header's hostname must be localhost/127.0.0.1 AND match this server's port, and if an Origin
// header is present (a browser always sends one on POST) its hostname AND port must also match —
// browsers define "origin" as scheme+host+port, so `Origin: http://127.0.0.1:9999` is just as
// cross-origin against a server bound to port 4321 as `Origin: http://evil.example` would be, even
// though the hostname alone looks local. Origin absent is accepted (a same-origin fetch from the
// served page, or a non-browser client like curl).
export function isTrustedLocalRequest(req: Request, port: number): boolean {
  const hostHeader = req.headers.get("host");
  if (!hostHeader) return false;
  const { hostname: hostHostname, port: hostPort } = splitHostPort(hostHeader);
  if (!LOCAL_HOSTNAMES.has(hostHostname)) return false;
  if (hostPort !== undefined && Number(hostPort) !== port) return false;

  const origin = req.headers.get("origin");
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    if (!LOCAL_HOSTNAMES.has(originUrl.hostname)) return false;
    const originPort = Number(originUrl.port || defaultPortForScheme(originUrl.protocol));
    return originPort === port;
  } catch {
    return false;
  }
}

// Opt-in local auth layer on top of isTrustedLocalRequest: even a same-origin request must present
// the per-instance (or operator-supplied) token, defeating e.g. a malicious local process that
// happens to share the loopback origin but doesn't know the token. Checked in priority order: an
// explicit header (the UI's fetch wrapper can set this), then the cookie the server sets on GET /
// (so the existing unmodified UI code's same-origin fetch() calls authenticate automatically without
// any UI change). Comparisons use constantTimeEqual (backed by crypto.timingSafeEqual) rather than
// `===` so a wrong token can't be brute-forced via timing.
export function isAuthorizedRequest(req: Request, _url: URL, token: string): boolean {
  const headerToken = req.headers.get("X-Aiqa-Token");
  if (headerToken) return constantTimeEqual(headerToken, token);

  const cookieToken = readCookie(req.headers.get("cookie"), "aiqa_token");
  if (cookieToken !== null) return constantTimeEqual(cookieToken, token);

  return false;
}

// --- Phase 5: unified authenticateRequest() ---------------------------------------------------

export type AuthKind = "shared-token" | "session" | "bearer";
export type AuthOutcome =
  | { ok: true; context: RequestContext; ambient: boolean; kind: AuthKind }
  | { ok: false; status: 401 | 403; error: string };

// FIX B6 (deferred): a later commit's `/api/v1` route dispatcher MUST reject `admin:*`-scoped
// routes whenever `outcome.kind === "shared-token"`, even though localHumanContext() below grants
// the full SCOPES set for local mode -- local shared-token auth is meant to authorize the
// loopback-only board UI, not remote-admin-shaped operations. There is no `/api/v1` route table to
// gate against yet in this commit, so that 403 is intentionally NOT implemented here; `kind` is
// exposed on AuthOutcome specifically so that future gate has something to check.
export function authenticateRequest(
  req: Request,
  url: URL,
  cfg: ServerConfig,
  sharedToken: string,
  requestId: string
): AuthOutcome {
  if (cfg.mode === "local") {
    // Local mode ONLY ever attempts shared-token auth -- a session cookie or Authorization: Bearer
    // header presented in local mode is simply ignored, falling straight through to this same
    // check (which then fails if no valid shared token is also present).
    if (isAuthorizedRequest(req, url, sharedToken)) {
      return { ok: true, context: localHumanContext({ requestId }), ambient: true, kind: "shared-token" };
    }
    return { ok: false, status: 401, error: "Missing or invalid auth token" };
  }

  // Service mode: the shared-token concept does not exist here at all -- a shared-token-shaped
  // credential is never even checked, let alone accepted.
  const authHeader = req.headers.get("authorization");
  if (authHeader && /^Bearer\s+/i.test(authHeader)) {
    const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    const result = authenticateToken(rawToken, { requestId });
    if (result.ok) {
      return { ok: true, context: result.context, ambient: false, kind: "bearer" };
    }
    // The specific reason (unknown/revoked/expired/disabled) is an enumeration risk if returned
    // to the client -- log it server-side only.
    console.error(`[aiqa] bearer auth failed requestId=${requestId} reason=${result.reason}`);
    return { ok: false, status: 401, error: "Invalid or expired token" };
  }

  const session = verifySession(req.headers.get("cookie"), cfg);
  if (!session) {
    return { ok: false, status: 401, error: "Not authenticated" };
  }

  if (session.principalId !== null) {
    // A PAT-backed session: re-check THIS SPECIFIC token's live revoked/expired status (and its
    // principal's disabled status) on every request. There is no raw token to re-run
    // authenticateToken() against (a session never stores the raw secret), so instead we
    // re-resolve the token row this session was minted from via its recorded tokenId and re-derive
    // current scopes/zones from that row, rather than trusting anything cached at issuance time.
    // This is the concrete mechanism behind the invariant: revoking a token invalidates any session
    // it backed on the very next request, without waiting for session expiry.
    if (!session.tokenId) return { ok: false, status: 401, error: "Not authenticated" };
    const principal = getPrincipal(session.principalId);
    if (!principal || principal.disabledAt) return { ok: false, status: 401, error: "Not authenticated" };
    const tokenRecord = listTokens(session.principalId).find((t) => t.id === session.tokenId);
    if (!tokenRecord) return { ok: false, status: 401, error: "Not authenticated" };
    if (tokenRecord.revokedAt) return { ok: false, status: 401, error: "Not authenticated" };
    const nowIsoStr = new Date().toISOString();
    if (!tokenRecord.expiresAt || tokenRecord.expiresAt <= nowIsoStr) {
      return { ok: false, status: 401, error: "Not authenticated" };
    }
    const context: RequestContext = {
      requestId,
      principalId: principal.id,
      actor: session.actor,
      principalType: principal.type,
      scopes: tokenRecord.scopes,
      zones: tokenRecord.zones,
    };
    return { ok: true, context, ambient: true, kind: "session" };
  }

  // A bootstrap-token-derived session (principalId === null): grants the full SCOPES set +
  // wildcard zone, principalType "service".
  const context: RequestContext = {
    requestId,
    principalId: null,
    actor: session.actor,
    principalType: "service",
    scopes: SCOPES,
    zones: [ZONE_WILDCARD],
  };
  return { ok: true, context, ambient: true, kind: "session" };
}

export function isAllowedOrigin(req: Request, cfg: ServerConfig): boolean {
  return cfg.allowedOrigins.includes(req.headers.get("origin") ?? "");
}
