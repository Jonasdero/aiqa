import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { Server } from "bun";
import { buildUiBundle } from "./build";
import { isTrustedLocalRequest, authenticateRequest, isAllowedOrigin, type AuthOutcome } from "./security";
import { resolveServerConfig, securityHeaders, redactForLog, forwardedView, type ServerConfig } from "./service-mode";
import { issueSession, verifySession, verifyCsrf, clearSessionCookies, revokeSession } from "./session";
import { createLimiter, AUTH_BUCKET, MUTATE_BUCKET } from "./ratelimit";
import { authenticateToken } from "../core/principals";
import { sha256Hex, constantTimeEqual } from "../core/crypto";
import { workspaceId } from "../core/paths";
import { requireScope, requireZone, AuthorizationError, type Scope, type RequestContext } from "../core/context";
import { API_V1_ROUTES, authorizeV1Route, canonicalizeV1Params, checkProjectZone, checkTaskZone, deniesAdminViaSharedToken, mapV1Error, mapV1Result } from "./api-v1";
import { readIdempotencyKey, withIdempotency } from "./idempotency";
import { getDb } from "../core/db";
import { redactHeaders, redactString, redactValue } from "../core/redact";
import {
  type ApiResult,
  deleteProjectApi,
  deleteTaskApi,
  getBoard,
  getEvidence,
  getPapercuts,
  getSearch,
  getStats,
  getTask,
  getTaskGit,
  postAddCriterion,
  postAddEvidence,
  postAddRegression,
  postAddTestPlanItem,
  postCheck,
  postComment,
  postDone,
  postMove,
  postNewTask,
  postPapercutPromote,
  postPapercutResolve,
  postPapercutIgnore,
  postPriority,
  postResult,
  postSetParent,
} from "./api";

const UI_DIR = path.join(import.meta.dir, "ui");
const INDEX_HTML = fs.readFileSync(path.join(UI_DIR, "index.html"), "utf-8");
const STYLES_CSS = fs.readFileSync(path.join(UI_DIR, "styles.css"), "utf-8");
const SIGNIN_HTML = fs.readFileSync(path.join(UI_DIR, "signin.html"), "utf-8");

function toResponse(result: ApiResult, preserveTopLevelKeys: readonly string[] = []): Response {
  if (result.bytes) {
    return new Response(result.bytes as BodyInit, {
      status: result.status,
      headers: { "content-type": result.contentType ?? "application/octet-stream", ...(result.headers ?? {}) },
    });
  }
  const json = result.json === undefined ? null : redactValue(result.json, { preserveTopLevelKeys });
  return new Response(JSON.stringify(json), {
    status: result.status,
    headers: { "content-type": "application/json", ...(result.headers ?? {}) },
  });
}

function hasTopLevelString(result: ApiResult, key: string): boolean {
  return result.json !== undefined && typeof result.json === "object" && result.json !== null && !Array.isArray(result.json) &&
    typeof (result.json as Record<string, unknown>)[key] === "string";
}

function jsonError(status: number, error: string, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify({ error: redactString(error) }), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });
}

// Shared by both the /api/v1 and legacy /api/* dispatch branches: enforces a matched route's
// requiredScope against the authenticated request context, returning a 403 Response if the scope
// is missing, or null if the check passed (including the `requiredScope === null` v1 whoami case).
// AuthorizationError.detail/.message contract (src/core/context.ts): contains ONLY the scope
// string, never a principal id/name/token value -- safe to surface as-is.
function checkRouteScope(context: RequestContext, requiredScope: Scope | null): Response | null {
  if (requiredScope === null) return null;
  try {
    requireScope(context, requiredScope);
    return null;
  } catch (err) {
    if (err instanceof AuthorizationError && err.code === "missing_scope") {
      return jsonError(403, err.message);
    }
    throw err;
  }
}

export type RouteMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface RouteContext {
  req: Request;
  url: URL;
  // FIX M8 (Phase 6, docs/architecture/agent-work-ledger-plan.md Section 9): the legacy /api/*
  // dispatch branch below now always populates this from the already-authenticated
  // AuthOutcome.context, so route handlers that need a RequestContext (postMove's lease-ownership
  // check; postDone, threaded for plumbing symmetry) no longer have to reach for it separately.
  requestContext: RequestContext;
}

export type RouteHandler = (params: string[], ctx: RouteContext) => Promise<Response> | Response;

function legacyTaskRoute(handler: RouteHandler): RouteHandler {
  return (params, ctx) => {
    const denied = checkTaskZone(params[0] ?? "", ctx.requestContext);
    return denied ? toResponse(denied) : handler(params, ctx);
  };
}

function decodeProjectParam(raw: string | undefined): string | null {
  try { return decodeURIComponent(raw ?? ""); } catch { return null; }
}

function legacyProjectRoute(handler: RouteHandler): RouteHandler {
  return (params, ctx) => {
    const project = decodeProjectParam(params[0]);
    if (project === null) return jsonError(400, "Invalid project name encoding");
    const denied = checkProjectZone(project, ctx.requestContext);
    return denied ? toResponse(denied) : handler(params, ctx);
  };
}

export interface RouteDef {
  method: RouteMethod;
  pattern: RegExp;
  // Mirrors api-v1.ts's V1RouteDef.requiredScope: checked by server.ts's legacy /api/* dispatcher
  // (via requireScope()) right before the handler runs. Every legacy route now declares a real
  // Scope here -- see the scope table in docs/architecture/agent-work-ledger-plan.md Section 8
  // risk 7 for the full route -> scope mapping and rationale.
  requiredScope: Scope;
  handler: RouteHandler;
}

// Wraps a POST handler that expects a parsed JSON body, sharing the same body-parsing (and
// malformed-JSON 400) behavior across every JSON-bodied route. FIX M8: `fn` now also receives the
// route's RequestContext (from RouteContext.requestContext) as a third argument, so a legacy
// route's handler can thread it into a command function (postMove's lease-ownership check) --
// most callers ignore this third argument entirely; only move/done use it.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function withJsonBody(fn: (params: string[], body: any, ctx: RequestContext) => ApiResult): RouteHandler {
  return async (params, { req, requestContext }) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let body: any;
    if (req.headers.get("content-length") === "0") {
      body = {};
    } else {
      try {
        body = await req.json();
      } catch {
        return jsonError(400, "Invalid JSON body");
      }
      if (body === null || typeof body !== "object" || Array.isArray(body)) {
        return jsonError(400, "JSON body must be an object");
      }
    }
    return toResponse(fn(params, body, requestContext));
  };
}

// Single ordered dispatch table for every /api/* route: {method, pattern, handler}. This is the
// one source of truth for both routing itself and the 405 handler's Allow header below — a new
// GET-only route added here automatically gets correct 405/Allow behavior with no second list to
// keep in sync.
export const API_ROUTES: RouteDef[] = [
  { method: "GET", pattern: /^\/api\/board$/, requiredScope: "task:read", handler: (_p, { url, requestContext }) => toResponse(getBoard(url.searchParams.get("project") ?? undefined, requestContext)) },
  { method: "GET", pattern: /^\/api\/stats$/, requiredScope: "task:read", handler: (_p, { url, requestContext }) => toResponse(getStats(url.searchParams.get("project") ?? undefined, requestContext)) },
  {
    method: "GET",
    pattern: /^\/api\/search$/,
    requiredScope: "task:read",
    handler: (_p, { url, requestContext }) => toResponse(getSearch(url.searchParams.get("q") ?? "", url.searchParams.get("project") ?? undefined, requestContext)),
  },
  {
    method: "GET",
    pattern: /^\/api\/papercuts$/,
    // No dedicated papercut scope exists in SCOPES -- task:read is the closest fit for a read.
    requiredScope: "task:read",
    handler: (_p, { url, requestContext }) => toResponse(requestContext.zones.includes("*") ? getPapercuts(url.searchParams.get("status") ?? undefined, url.searchParams.get("project") ?? undefined, url.searchParams.get("category") ?? undefined) : { status: 403, json: { error: "Papercuts require access to all zones" } }),
  },
  { method: "GET", pattern: /^\/api\/tasks\/([^/]+)$/, requiredScope: "task:read", handler: legacyTaskRoute((p, { requestContext }) => toResponse(getTask(p[0], requestContext))) },
  // Destructive delete. cascade is read from the ?cascade=1 query param (not a JSON body) — DELETE
  // requests routinely carry no body, and this keeps option-reading consistent with the GET routes
  // above rather than depending on withJsonBody's body-parsing.
  {
    method: "DELETE",
    pattern: /^\/api\/tasks\/([^/]+)$/,
    requiredScope: "task:delete",
    handler: legacyTaskRoute((p, { url, requestContext }) => toResponse(deleteTaskApi(p[0], { cascade: url.searchParams.get("cascade") === "1" }, requestContext))),
  },
  { method: "GET", pattern: /^\/api\/tasks\/([^/]+)\/git$/, requiredScope: "task:read", handler: legacyTaskRoute((p) => toResponse(getTaskGit(p[0]))) },
  // Destructive whole-project delete, mirroring `aiqa project delete <name> --yes`. Behind the same
  // same-origin + auth gate as every other /api/* route (enforced in fetch() below). The captured
  // name is URL-decoded so projects with encoded characters resolve to their real name.
  {
    method: "DELETE",
    pattern: /^\/api\/projects\/([^/]+)$/,
    requiredScope: "project:write",
    handler: legacyProjectRoute((p, { requestContext }) => toResponse(deleteProjectApi(decodeProjectParam(p[0]) ?? "", requestContext))),
  },
  { method: "GET", pattern: /^\/api\/evidence\/([^/]+)\/([^/]+)$/, requiredScope: "task:read", handler: legacyTaskRoute((p) => toResponse(getEvidence(p[0], p[1]))) },

  {
    // Size (413) is now checked up front in fetch()'s pipeline (before this handler ever runs)
    // against cfg.maxEvidenceBytes, so this handler no longer duplicates that check itself.
    method: "POST",
    pattern: /^\/api\/tasks\/([^/]+)\/evidence$/,
    requiredScope: "evidence:write",
    handler: legacyTaskRoute(async (p, { req, url, requestContext }) => {
      const buf = Buffer.from(await req.arrayBuffer());
      const caption = url.searchParams.get("caption") ?? undefined;
      return toResponse(postAddEvidence(p[0], buf, caption, requestContext));
    }),
  },
  { method: "POST", pattern: /^\/api\/tasks$/, requiredScope: "task:create", handler: withJsonBody((_p, body, ctx) => {
    try { requireZone(ctx, "local"); } catch (err) { return mapV1Error(err, ctx); }
    for (const key of ["parentId", "dupReuse", "dupRelated"]) {
      const target = body[key];
      if (typeof target === "string") { const denied = checkTaskZone(target, ctx); if (denied) return denied; }
    }
    return postNewTask(body, ctx);
  }) },
  // FIX M8: ctx is threaded through so postMove's lease-ownership check (leaseTransitionProblems)
  // has a real RequestContext to check ownership against, now that a legacy /api/* move request
  // also respects the Phase 6 in_progress lease gate.
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/move$/, requiredScope: "task:transition", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postMove(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/comment$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postComment(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/pass$/, requiredScope: "verification:write", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postResult(p[0], "pass", body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/fail$/, requiredScope: "verification:write", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postResult(p[0], "fail", body, ctx))) },
  // Status transition, mirrors move's scope even though it's a dedicated shortcut route. ctx is
  // threaded through for the in-transaction zone recheck -- see postDone's own comment.
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/done$/, requiredScope: "task:transition", handler: legacyTaskRoute(withJsonBody((p, _body, ctx) => postDone(p[0], ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/priority$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postPriority(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/check$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postCheck(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/criteria$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postAddCriterion(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/testplan$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postAddTestPlanItem(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/regression$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => postAddRegression(p[0], body, ctx))) },
  { method: "POST", pattern: /^\/api\/tasks\/([^/]+)\/parent$/, requiredScope: "task:update", handler: legacyTaskRoute(withJsonBody((p, body, ctx) => {
    if (typeof body.parentId === "string") { const denied = checkTaskZone(body.parentId, ctx); if (denied) return denied; }
    return postSetParent(p[0], body, ctx);
  })) },
  // No dedicated papercut scope exists -- task:update is the closest fit for a resolve.
  { method: "POST", pattern: /^\/api\/papercuts\/([^/]+)\/resolve$/, requiredScope: "task:update", handler: withJsonBody((p, body, ctx) => ctx.zones.includes("*") ? postPapercutResolve(p[0], body, ctx) : { status: 403, json: { error: "Papercuts require access to all zones" } }) },
  { method: "POST", pattern: /^\/api\/papercuts\/([^/]+)\/ignore$/, requiredScope: "task:update", handler: withJsonBody((p, body, ctx) => ctx.zones.includes("*") ? postPapercutIgnore(p[0], body, ctx) : { status: 403, json: { error: "Papercuts require access to all zones" } }) },
  // Promote creates a new task from a papercut, hence task:create rather than task:update.
  { method: "POST", pattern: /^\/api\/papercuts\/([^/]+)\/promote$/, requiredScope: "task:create", handler: withJsonBody((p, body, ctx) => ctx.zones.includes("*") ? postPapercutPromote(p[0], body, ctx) : { status: 403, json: { error: "Papercuts require access to all zones" } }) },
];

// Matches `pathname` against a route table, returning the matched route + its captured params for
// the request's own method, plus the full set of methods any route registers for that pathname
// (used to build the 405 response's Allow header when the method doesn't match). Generic over any
// route-def shape that has at least {method, pattern} (RouteDef and api-v1.ts's V1RouteDef both
// qualify) -- the table is always passed explicitly by the caller (server.ts's two dispatch
// branches, and tests that exercise this against an ad hoc table without touching the real one).
export function matchApiRoute<T extends { method: RouteMethod; pattern: RegExp }>(
  pathname: string,
  method: string,
  routes: readonly T[],
): { route?: T; params?: string[]; allowedMethods: Set<RouteMethod> } {
  const allowedMethods = new Set<RouteMethod>();
  let route: T | undefined;
  let params: string[] | undefined;
  for (const candidate of routes) {
    const match = candidate.pattern.exec(pathname);
    if (!match) continue;
    allowedMethods.add(candidate.method as RouteMethod);
    if (!route && candidate.method === method) {
      route = candidate;
      params = match.slice(1);
    }
  }
  return { route, params, allowedMethods };
}

const EVIDENCE_ROUTE_PATTERN = /^\/api(?:\/v1)?\/tasks\/[^/]+\/evidence$/;

function isStateChanging(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
}

function isPrefixGated(pathname: string): boolean {
  return pathname.startsWith("/auth/") || pathname.startsWith("/api/");
}

function bodySizeError(req: Request, cfg: ServerConfig, pathname: string, method: string): { status: number; message: string } | null {
  if (!isStateChanging(method)) return null;
  const contentLengthHeader = req.headers.get("content-length");
  // A body-less DELETE legitimately carries no Content-Length (curl, browsers); a chunked one may
  // carry a body of unknown size, so it still needs the length gate.
  const mayHaveBody = method !== "DELETE" || req.headers.has("transfer-encoding");
  // Local mode tolerates a missing Content-Length (no body), but never a chunked body: its size
  // is unknown and the reads below buffer it whole.
  if (contentLengthHeader === null) {
    const needsLength = cfg.mode === "service" ? mayHaveBody : req.headers.has("transfer-encoding");
    return needsLength ? { status: 411, message: "Content-Length required" } : null;
  }
  const contentLength = Number(contentLengthHeader);
  const isEvidenceRoute = EVIDENCE_ROUTE_PATTERN.test(pathname);
  const limit = isEvidenceRoute ? cfg.maxEvidenceBytes : cfg.maxJsonBytes;
  if (contentLength > limit) return { status: 413, message: isEvidenceRoute ? "Evidence upload too large" : "Request body too large" };
  return null;
}

// Applies the shared security headers + path-scoped Cache-Control to every response, success or
// error, at every return point in fetch() below.
function finalize(res: Response, cfg: ServerConfig, pathname: string): Response {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(securityHeaders(cfg))) headers.set(k, v);
  if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
    headers.set("Cache-Control", "no-store");
  }
  return new Response(res.body, { status: res.status, headers });
}

// Reads a sign-in credential from either a JSON body ({"token": "..."}), an
// application/x-www-form-urlencoded body (the plain no-JS sign-in form's default submission), or
// an Authorization: Bearer header, and reports whether the caller wants a JSON response back
// (scripted client) vs. a redirect (the plain HTML form).
async function readAuthCredential(req: Request): Promise<{ raw: string | null; wantsJson: boolean }> {
  const contentType = req.headers.get("content-type") ?? "";
  const accept = req.headers.get("accept") ?? "";
  const wantsJson = contentType.includes("application/json") || accept.includes("application/json");
  let token: string | null = null;
  try {
    if (contentType.includes("application/json")) {
      const body = (await req.json()) as { token?: unknown };
      if (typeof body?.token === "string") token = body.token;
    } else {
      const text = await req.text();
      const params = new URLSearchParams(text);
      const t = params.get("token");
      if (typeof t === "string" && t.length > 0) token = t;
    }
  } catch {
    token = null;
  }
  if (!token) {
    const bearer = req.headers.get("authorization");
    if (bearer && /^Bearer\s+/i.test(bearer)) token = bearer.replace(/^Bearer\s+/i, "").trim();
  }
  return { raw: token, wantsJson };
}

// Appends a DISPLAY-ONLY Tailscale login label to an already-resolved actor identity. Never
// establishes auth, mints a session, or grants a scope -- see forwardedView()'s doc comment
// (src/server/service-mode.ts) for the invariant this must uphold. Extracted (rather than inlined
// at the one call site) so it's independently unit-testable, mirroring api-v1.ts's
// deniesAdminViaSharedToken() convention for security-adjacent one-liners.
export function labelActorWithTailscale(actor: string, tailscaleLogin: string | null): string {
  return tailscaleLogin ? `${actor} (ts:${tailscaleLogin})` : actor;
}

async function handleAuthSignIn(req: Request, cfg: ServerConfig, srv: Server<undefined>): Promise<Response> {
  const { raw, wantsJson } = await readAuthCredential(req);
  if (!raw) return jsonError(401, "Missing token");

  let principalId: string | null;
  let actor: string;
  let tokenId: string | undefined;

  if (cfg.bootstrapTokenHash && constantTimeEqual(sha256Hex(raw), cfg.bootstrapTokenHash)) {
    principalId = null;
    actor = "bootstrap";
  } else {
    const result = authenticateToken(raw);
    if (!result.ok) return jsonError(401, "Invalid or expired token");
    principalId = result.context.principalId;
    actor = result.context.actor ?? "unknown";
    tokenId = result.tokenId;
  }

  // Auth has already succeeded above (bootstrap or PAT branch) -- forwardedView() only ever labels
  // the already-resolved actor, it is never consulted to decide whether auth succeeds.
  const view = forwardedView(req, srv, cfg);
  actor = labelActorWithTailscale(actor, view.tailscaleLogin);

  const { setCookies } = issueSession(cfg, { principalId, actor, tokenId });
  if (wantsJson) {
    const res = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
    for (const c of setCookies) res.headers.append("Set-Cookie", c);
    return res;
  }
  // Plain non-JS form POST -- redirect back to "/" so the browser lands on the (now
  // session-authenticated) board.
  const res = new Response(null, { status: 302, headers: { Location: "/" } });
  for (const c of setCookies) res.headers.append("Set-Cookie", c);
  return res;
}

export function createServer(opts: { port: number; config?: ServerConfig }): { server: Server<undefined>; url: string; token: string } {
  let boundPort = opts.port;
  const cfg = opts.config ?? resolveServerConfig({});
  const token = process.env.AIQA_SERVER_TOKEN || crypto.randomBytes(24).toString("hex");
  // Service mode has no meaningful "shared token" concept once authenticateRequest() no longer
  // uses one for it -- and printing anything token/secret-shaped at startup in service mode is
  // exactly the kind of leak this phase is trying to close, so this print is local-mode only.
  if (cfg.mode === "local") {
    console.log(`aiqa server auth token: ${redactString(token, [token])} (or set AIQA_SERVER_TOKEN to override)`);
  }

  const limiter = createLimiter();

  // Shared steps 7-10 (size gate, auth, CSRF+origin-presence, MUTATE_BUCKET rate limit) for BOTH
  // the legacy /api/* branch and the new /api/v1/* branch below -- factored out so the two surfaces
  // can never drift on this shared security behavior. Returns either a ready-to-send error Response
  // (short-circuit) or the successful AuthOutcome for the caller to dispatch against.
  function runApiSecurityPipeline(
    req: Request,
    url: URL,
    pathname: string,
    method: string,
    srv: Server<undefined>,
    requestId: string
  ): { ok: true; outcome: Extract<AuthOutcome, { ok: true }> } | { ok: false; response: Response } {
    // Step 7: size gate BEFORE any body read.
    const sizeError = bodySizeError(req, cfg, pathname, method);
    if (sizeError) return { ok: false, response: finalize(jsonError(sizeError.status, sizeError.message), cfg, pathname) };

    // Step 8: one unified auth call site.
    const outcome = authenticateRequest(req, url, cfg, token, requestId);
    if (!outcome.ok) {
      return { ok: false, response: finalize(jsonError(outcome.status, outcome.error), cfg, pathname) };
    }

    // Populate ctx.idempotencyKey once, right after auth succeeds (Phase 7,
    // docs/architecture/agent-work-ledger-plan.md Section 9) -- available even though only /api/v1
    // enforces on it for now. Reads the header via the same readIdempotencyKey() helper
    // withIdempotency() itself uses, so the two can never drift on the regex. Spread into a new
    // context object since RequestContext fields carry no in-place mutation contract.
    const idempotencyKeyHeader = readIdempotencyKey(req);
    if (typeof idempotencyKeyHeader === "string") {
      outcome.context = { ...outcome.context, idempotencyKey: idempotencyKeyHeader };
    }

    // Step 9: CSRF (+ Origin-presence) check, service mode only, for ambient + state-changing
    // requests. Local-mode shared-token auth is ALSO "ambient" but deliberately gets no new
    // friction beyond isTrustedLocalRequest's existing same-origin check (already enforced
    // in step 3) -- verifyCsrf is never applied to kind === "shared-token", and this whole
    // block is skipped in local mode. Bearer auth has ambient === false, so it's exempt too:
    // a bearer POST needs no CSRF header since it's not a browser-driven flow.
    if (cfg.mode === "service" && outcome.ambient && isStateChanging(method)) {
      if (!req.headers.get("origin")) {
        return { ok: false, response: finalize(jsonError(403, "Cross-origin request rejected"), cfg, pathname) };
      }
      if (outcome.kind === "session") {
        const session = verifySession(req.headers.get("cookie"), cfg);
        if (!session || !verifyCsrf(req, session, cfg)) {
          return { ok: false, response: finalize(jsonError(403, "CSRF check failed"), cfg, pathname) };
        }
      }
    }

    // Step 10: MUTATE_BUCKET rate limit, service mode + state-changing only. Keyed by the
    // authenticated principal when known, else the real peer IP directly (never the
    // forwarded/XFF-derived view).
    if (cfg.mode === "service" && isStateChanging(method)) {
      const peer = srv.requestIP(req);
      const rlKey = outcome.context.principalId ?? peer?.address ?? "unknown";
      const { allowed, retryAfterSec } = limiter.take(rlKey, MUTATE_BUCKET);
      if (!allowed) {
        return {
          ok: false,
          response: finalize(jsonError(429, "Too many requests", { "Retry-After": String(retryAfterSec) }), cfg, pathname),
        };
      }
    }

    return { ok: true, outcome: outcome as Extract<AuthOutcome, { ok: true }> };
  }

  const server = Bun.serve({
    hostname: cfg.bindAddress,
    port: opts.port,
    async fetch(req, srv) {
      const requestId = crypto.randomUUID();
      const url = new URL(req.url);
      const { pathname } = url;
      const method = req.method;

      try {
        // Step 3: origin/host gate, covering /auth/* and /api/* (and, in preparation for a future
        // /api/v1/* prefix, anything starting with /api/) via one shared prefix check rather than
        // three copy-pasted `if` blocks.
        if (isPrefixGated(pathname)) {
          if (cfg.mode === "local") {
            if (!isTrustedLocalRequest(req, boundPort)) {
              return finalize(jsonError(403, "Cross-origin request rejected"), cfg, pathname);
            }
          } else {
            const origin = req.headers.get("origin");
            if (origin && !isAllowedOrigin(req, cfg)) {
              return finalize(jsonError(403, "Cross-origin request rejected"), cfg, pathname);
            }
            // Origin-ABSENT-on-state-changing-request enforcement happens later (alongside the
            // CSRF check, once auth kind is known) -- a non-browser bearer client legitimately
            // sends no Origin at all, and this early gate can't yet distinguish auth kind.
          }
        }

        // Step 4: AUTH_BUCKET rate limit on /auth/session POST/DELETE, service mode only, BEFORE
        // any bootstrap-token/PAT comparison work happens. Keyed by the real peer IP directly
        // (never the forwarded/XFF-derived view) so a spoofed X-Forwarded-For can't bypass it.
        if (cfg.mode === "service" && pathname === "/auth/session" && (method === "POST" || method === "DELETE")) {
          const peer = srv.requestIP(req);
          const rlKey = peer?.address ?? "unknown";
          const { allowed, retryAfterSec } = limiter.take(rlKey, AUTH_BUCKET);
          if (!allowed) {
            return finalize(jsonError(429, "Too many attempts", { "Retry-After": String(retryAfterSec) }), cfg, pathname);
          }
        }

        // Step 5: static routes. GET /app.js and GET /styles.css below are intentionally reachable
        // without any /auth/-or-/api/-prefix gate (isPrefixGated() only covers those two prefixes):
        // they serve only the UI JS bundle and stylesheet, with no secrets embedded, and every real
        // data access already goes through the gated /api/* surface -- do not "fix" this into an
        // unnecessary auth loop.
        if (method === "GET" && pathname === "/") {
          if (cfg.mode === "local") {
            // Sets the token cookie so the existing (unmodified) UI's same-origin fetch() calls —
            // which send cookies by default (credentials: 'same-origin') — authenticate automatically.
            return finalize(
              new Response(INDEX_HTML, {
                headers: {
                  "content-type": "text/html",
                  "Set-Cookie": `aiqa_token=${token}; Path=/; HttpOnly; SameSite=Strict`,
                  // `aiqa ui` reads these to reuse only the server of its own workspace.
                  "x-aiqa-workspace": workspaceId(),
                  "x-aiqa-pid": String(process.pid),
                },
              }),
              cfg,
              pathname
            );
          }
          const session = verifySession(req.headers.get("cookie"), cfg);
          if (!session) {
            return finalize(new Response(SIGNIN_HTML, { headers: { "content-type": "text/html" } }), cfg, pathname);
          }
          // Accepted B1 risk: once a service-mode session is granted, the board's subsequent
          // /api/* calls (the legacy, unversioned surface) are reachable via that session. That
          // legacy surface now enforces per-route scopes (see API_ROUTES' requiredScope and
          // checkRouteScope() above), but it still has no tasks.version CAS on its write routes —
          // two signed-in browser tabs, each with sufficient scope, can silently last-write-wins
          // clobber each other's edits there. This is a deliberate, user-approved scope decision
          // for this phase (see docs/architecture/agent-work-ledger-plan.md), not an oversight.
          return finalize(new Response(INDEX_HTML, { headers: { "content-type": "text/html" } }), cfg, pathname);
        }
        if (method === "GET" && pathname === "/app.js") {
          const js = await buildUiBundle();
          return finalize(new Response(js, { headers: { "content-type": "text/javascript" } }), cfg, pathname);
        }
        if (method === "GET" && pathname === "/styles.css") {
          return finalize(new Response(STYLES_CSS, { headers: { "content-type": "text/css" } }), cfg, pathname);
        }

        // Step 6: service-mode-only /auth/session routes.
        if (cfg.mode === "service" && pathname === "/auth/session") {
          if (method === "POST") {
            const sizeError = bodySizeError(req, cfg, pathname, method);
            if (sizeError) return finalize(jsonError(sizeError.status, sizeError.message), cfg, pathname);
            // /auth/session is a browser-only endpoint by construction (the sign-in form always
            // sends an Origin) -- require it present, same as any other state-changing
            // session-relevant request.
            if (!req.headers.get("origin")) {
              return finalize(jsonError(403, "Cross-origin request rejected"), cfg, pathname);
            }
            return finalize(await handleAuthSignIn(req, cfg, srv), cfg, pathname);
          }
          if (method === "DELETE") {
            if (!req.headers.get("origin")) {
              return finalize(jsonError(403, "Cross-origin request rejected"), cfg, pathname);
            }
            const session = verifySession(req.headers.get("cookie"), cfg);
            if (!session) return finalize(jsonError(401, "Not authenticated"), cfg, pathname);
            // Logout is state-changing, so it goes through the same CSRF check as any other
            // session-authenticated mutation -- never special-cased to skip it.
            if (!verifyCsrf(req, session, cfg)) {
              return finalize(jsonError(403, "CSRF check failed"), cfg, pathname);
            }
            revokeSession(session);
            const res = new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
            for (const c of clearSessionCookies(cfg)) res.headers.append("Set-Cookie", c);
            return finalize(res, cfg, pathname);
          }
          return finalize(jsonError(405, "Method not allowed", { Allow: "POST, DELETE" }), cfg, pathname);
        }

        // /api/v1/* is a new, additive trust-zone-3 surface (Phase 5, docs/architecture/
        // agent-work-ledger-plan.md Section 4): reachable in BOTH local and service mode, exactly
        // like the legacy /api/* surface (the auth OUTCOME -- shared-token in local mode, bearer/
        // session in service mode -- already determines what's allowed via scopes). It shares the
        // exact steps 7/8/9/10 pipeline with /api/* (runApiSecurityPipeline above) so the two
        // surfaces can never drift on that shared security behavior, then adds its own step 11:
        // FIX B6 (local-mode shared-token admin-scope carve-out) and a real requireScope() check,
        // right before dispatch.
        if (pathname.startsWith("/api/v1/")) {
          const pipeline = runApiSecurityPipeline(req, url, pathname, method, srv, requestId);
          if (!pipeline.ok) return pipeline.response;
          const { outcome } = pipeline;

          const { route, params: rawParams, allowedMethods } = matchApiRoute(pathname, method, API_V1_ROUTES);
          if (!route) {
            if (allowedMethods.size > 0) {
              return finalize(jsonError(405, "Method not allowed", { Allow: [...allowedMethods].join(", ") }), cfg, pathname);
            }
            return finalize(jsonError(404, "Not found"), cfg, pathname);
          }

          // FIX B6: local shared-token auth nominally "has" every scope via localHumanContext()'s
          // full SCOPES grant, but it must never reach an admin:*-scoped /api/v1 route -- that
          // grant is meant to authorize the loopback-only board UI, not remote-admin operations.
          // See src/server/api-v1.ts's deniesAdminViaSharedToken() for the extracted, directly
          // unit-tested predicate this checks.
          if (deniesAdminViaSharedToken(route, outcome.kind)) {
            return finalize(
              jsonError(403, "Local shared-token auth cannot access admin-scoped /api/v1 routes"),
              cfg,
              pathname
            );
          }

          const scopeError = checkRouteScope(outcome.context, route.requiredScope);
          if (scopeError) return finalize(scopeError, cfg, pathname);

          const params = canonicalizeV1Params(route, rawParams ?? []);
          const result = await withIdempotency(
            getDb(),
            outcome.context,
            route.name,
            route.idempotency,
            req,
            url,
            () => route.handler(params, { req, url, requestContext: outcome.context }),
            (bodyText) => authorizeV1Route(route, params, outcome.context, bodyText)
          );
          const preserveCredential = route.name === "POST /api/v1/tasks/:id/claim" && result.status === 200 && hasTopLevelString(result, "leaseToken")
            ? "leaseToken"
            : route.name === "POST /api/v1/principals/:id/tokens" && result.status === 201 && hasTopLevelString(result, "token")
              ? "token"
              : null;
          const mapped = preserveCredential ? result : mapV1Result(result, outcome.context);
          return finalize(toResponse(mapped, preserveCredential ? [preserveCredential] : []), cfg, pathname);
        }

        if (pathname.startsWith("/api/")) {
          const pipeline = runApiSecurityPipeline(req, url, pathname, method, srv, requestId);
          if (!pipeline.ok) return pipeline.response;
          const { outcome } = pipeline;

          // Step 12: dispatch, now scope-checked per route -- see checkRouteScope() above and the
          // route -> scope table in docs/architecture/agent-work-ledger-plan.md Section 8 risk 7.
          // The remaining accepted B1 risk is last-write-wins on legacy write routes (no
          // tasks.version CAS), not missing scope checks.
          const { route, params, allowedMethods } = matchApiRoute(pathname, method, API_ROUTES);
          if (route) {
            const scopeError = checkRouteScope(outcome.context, route.requiredScope);
            if (scopeError) return finalize(scopeError, cfg, pathname);
            return finalize(await route.handler(params ?? [], { req, url, requestContext: outcome.context }), cfg, pathname);
          }
          if (allowedMethods.size > 0) {
            return finalize(jsonError(405, "Method not allowed", { Allow: [...allowedMethods].join(", ") }), cfg, pathname);
          }
        }

        return finalize(jsonError(404, "Not found"), cfg, pathname);
      } catch (err) {
        if (pathname.startsWith("/api/v1/")) {
          return finalize(toResponse(mapV1Error(err, { requestId })), cfg, pathname);
        }
        // Step 13: local mode keeps today's verbatim error-message behavior exactly (pinned by
        // local-mode-regression.test.ts). Service mode never leaks the real message -- it's routed
        // through redactForLog() to console.error (stderr) instead, tagged with requestId so an
        // operator can correlate the generic client-facing error with the detailed server-side log.
        if (cfg.mode === "local") {
          const message = err instanceof Error ? err.message : String(err);
          return finalize(jsonError(500, message), cfg, pathname);
        }
        const message = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : undefined;
        console.error(`[aiqa] internal error requestId=${requestId}`, redactForLog({ message, stack, headers: redactHeaders(req.headers) }));
        return finalize(
          new Response(JSON.stringify({ error: "Internal error", code: "internal", requestId }), {
            status: 500,
            headers: { "content-type": "application/json" },
          }),
          cfg,
          pathname
        );
      }
    },
  });

  boundPort = server.port ?? boundPort;
  const url = `http://127.0.0.1:${boundPort}`;
  return { server, url, token };
}
