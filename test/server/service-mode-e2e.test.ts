import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";
import crypto from "node:crypto";
import { Database } from "bun:sqlite";
import { getBoard } from "../../src/server/api";
import { evidenceTaskDir } from "../../src/core/paths";
import { createServer, API_ROUTES, labelActorWithTailscale } from "../../src/server/server";
import { parseCsrfCookie } from "../../src/server/ui/api";
import { authenticateRequest } from "../../src/server/security";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken, revokeToken } from "../../src/core/principals";
import { SCOPES } from "../../src/core/context";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { addDependency, createTask, setParent } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-service-e2e-"));
  process.env.AIQA_HOME = tmpHome;
});
afterEach(() => {
  stop?.(); stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// --- F2: labelActorWithTailscale (plain, synchronous -- no live HTTP round-trip needed) ---------

test("labelActorWithTailscale: null tailscaleLogin returns the actor unchanged", () => {
  expect(labelActorWithTailscale("bootstrap", null)).toBe("bootstrap");
});

test("labelActorWithTailscale: present tailscaleLogin appends ' (ts:<login>)' to the actor", () => {
  expect(labelActorWithTailscale("bootstrap", "alice@example.com")).toBe("bootstrap (ts:alice@example.com)");
});

function base() {
  const at = nowIso();
  return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at };
}

const BOOTSTRAP_TOKEN = "bootstrap-e2e-secret";
const GOOD_ORIGIN = "http://good.example";

function makeServiceConfig(overrides?: Partial<ServerConfig>): ServerConfig {
  return {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: [GOOD_ORIGIN],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex(BOOTSTRAP_TOKEN),
    allowInsecureCookies: false,
    ...overrides,
  };
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0];
}

async function signIn(url: string, rawToken: string): Promise<{ cookies: string[]; csrfToken: string | null }> {
  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: GOOD_ORIGIN, accept: "application/json" },
    body: JSON.stringify({ token: rawToken }),
  });
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const csrfCookie = setCookies.find((c) => /aiqa_csrf=/.test(c));
  const csrfToken = csrfCookie ? cookiePair(csrfCookie).split("=")[1] : null;
  return { cookies: setCookies.map(cookiePair), csrfToken };
}

// --- 5 / 6: origin gate + rate limiting -----------------------------------------------------------

test("B2: POST /auth/session from a foreign Origin -> 403", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://evil.example" },
    body: JSON.stringify({ token: BOOTSTRAP_TOKEN }),
  });
  expect(res.status).toBe(403);
});

test("B2/S5: a 6th auth attempt in the refill window is 429'd with Retry-After, and the rate-limit key is the real peer IP even under a spoofed X-Forwarded-For", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  let lastStatus = 0;
  for (let i = 0; i < 6; i++) {
    const res = await fetch(`${url}/auth/session`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: GOOD_ORIGIN,
        // A distinct spoofed XFF value on every request -- if the limiter were keyed off this,
        // each request would look like a fresh client and never hit the bucket.
        "x-forwarded-for": `10.0.0.${i}`,
      },
      body: JSON.stringify({ token: "wrong-token" }),
    });
    lastStatus = res.status;
  }
  expect(lastStatus).toBe(429);
  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: GOOD_ORIGIN, "x-forwarded-for": "10.0.0.99" },
    body: JSON.stringify({ token: "wrong-token" }),
  });
  expect(res.status).toBe(429);
  expect(res.headers.get("retry-after")).not.toBeNull();
});

test("cross-origin matrix: wrong Origin on /api/* -> 403; Origin absent on a session-authenticated POST -> 403; Origin absent on a bearer-authenticated POST -> 200", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const wrongOrigin = await fetch(`${url}/api/board`, { headers: { origin: "http://evil.example" } });
  expect(wrongOrigin.status).toBe(403);

  const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);
  const cookieHeader = cookies.join("; ");
  const absentOriginSession = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader, "X-Aiqa-Csrf": csrfToken ?? "" },
    body: JSON.stringify({ type: "feature", project: "p", title: "t", description: "d" }),
  });
  expect(absentOriginSession.status).toBe(403);

  const principal = createPrincipal({ name: "agent-a", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id,
    scopes: ["task:create"],
    zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const bearerNoOrigin = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ type: "feature", project: "p", title: "t2", description: "d2" }),
  });
  expect(bearerNoOrigin.status).toBe(201);
});

// --- 7: size gates ---------------------------------------------------------------------------------

test("oversized JSON body (>1MiB) on /api/tasks is rejected with 413 before the body is read", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const { hostname, port } = new URL(url);
  const principal = createPrincipal({ name: "agent-b", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id, scopes: ["task:create"], zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const oversizedLength = 1024 * 1024 + 1;
  const response: string = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      const head = [
        `POST /api/tasks HTTP/1.1`,
        `Host: ${hostname}:${port}`,
        `Authorization: Bearer ${rawToken}`,
        `Content-Type: application/json`,
        `Content-Length: ${oversizedLength}`,
        `Connection: close`,
        "", "",
      ].join("\r\n");
      socket.write(head);
    });
    let data = "";
    socket.on("data", (c) => { data += c.toString("utf-8"); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
  });
  expect(response).toContain(" 413 ");
});

test("oversized evidence upload (>25MiB) is still rejected with 413, now via cfg.maxEvidenceBytes", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const { hostname, port } = new URL(url);
  const principal = createPrincipal({ name: "agent-c", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id, scopes: ["evidence:write"], zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const oversizedLength = 25 * 1024 * 1024 + 1;
  const response: string = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      const head = [
        `POST /api/tasks/${id}/evidence HTTP/1.1`,
        `Host: ${hostname}:${port}`,
        `Authorization: Bearer ${rawToken}`,
        `Content-Type: image/png`,
        `Content-Length: ${oversizedLength}`,
        `Connection: close`,
        "", "",
      ].join("\r\n");
      socket.write(head);
    });
    let data = "";
    socket.on("data", (c) => { data += c.toString("utf-8"); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
  });
  expect(response).toContain(" 413 ");
  expect(response).toContain("Evidence upload too large");
});

test("a state-changing request with NO Content-Length header in service mode is rejected with 411", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const { hostname, port } = new URL(url);
  const response: string = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      const head = [
        `POST /api/tasks HTTP/1.0`,
        `Host: ${hostname}:${port}`,
        `Origin: ${GOOD_ORIGIN}`,
        `Connection: close`,
        "", "",
      ].join("\r\n");
      socket.write(head);
    });
    let data = "";
    socket.on("data", (c) => { data += c.toString("utf-8"); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
  });
  expect(response).toContain(" 411 ");
});

// --- 11: B6 preparation-only -----------------------------------------------------------------------

test("B6 prep: authenticateRequest reports kind 'shared-token' in local mode (no /api/v1 gate exists yet -- deferred)", () => {
  const localCfg: ServerConfig = makeServiceConfig({ mode: "local" });
  const req = new Request("http://127.0.0.1:1/api/board", { headers: { "X-Aiqa-Token": "the-shared-token" } });
  const outcome = authenticateRequest(req, new URL(req.url), localCfg, "the-shared-token", "req-1");
  expect(outcome.ok).toBe(true);
  if (outcome.ok) expect(outcome.kind).toBe("shared-token");
});

test("local mode ignores a session cookie or Bearer header -- only shared-token auth is ever attempted", () => {
  const localCfg: ServerConfig = makeServiceConfig({ mode: "local" });
  const req = new Request("http://127.0.0.1:1/api/board", {
    headers: { cookie: "__Host-aiqa_session=bogus.sig", authorization: "Bearer aiqa_pat_whatever" },
  });
  const outcome = authenticateRequest(req, new URL(req.url), localCfg, "the-real-token", "req-2");
  expect(outcome.ok).toBe(false);
  if (!outcome.ok) expect(outcome.error).toBe("Missing or invalid auth token");
});

test("service mode never accepts a shared-token-shaped credential -- there is no shared-token concept there", () => {
  const cfg = makeServiceConfig();
  const req = new Request("http://x/api/board", { headers: { "X-Aiqa-Token": "some-shared-token" } });
  const outcome = authenticateRequest(req, new URL(req.url), cfg, "some-shared-token", "req-3");
  expect(outcome.ok).toBe(false);
});

// --- 12: no secrets in logs --------------------------------------------------------------------------

// This test starts a real Bun.serve server and makes three real network round trips (two
// /auth/session POSTs plus the forced-500 GET) against it, on top of real SQLite + git-audit work
// done by createServer()/createPrincipal()/mintToken(). Under full-suite contention (bun test's
// default max-concurrency is 20) that real I/O can occasionally exceed bun's default 5000ms
// per-test timeout, which bun reports as a plain test failure indistinguishable at a glance from an
// assertion failure. That is a timing/scheduling issue, not a redaction defect: the security
// assertions below are unchanged, and the length-floor + literal-secret guarantees they depend on
// are independently pinned in test/phase16-secret-redaction.test.ts (see the "redactString ...
// length guard" tests there). Give this test headroom instead of racing the default budget.
test("no-secrets-in-logs: a forced 500 and a POST /auth/session cycle never leak a raw token/cookie substring to console", async () => {
  const cfg = makeServiceConfig();
  const originalLength = API_ROUTES.length;
  API_ROUTES.push({
    method: "GET",
    pattern: /^\/api\/boom-service$/,
    requiredScope: "task:read",
    handler: () => { throw new Error(`boom with aiqa_pat_${"x".repeat(20)} inside`); },
  });
  const logSpy = spyOn(console, "log");
  const errSpy = spyOn(console, "error");
  try {
    const { server, url } = createServer({ port: 0, config: cfg });
    stop = () => server.stop(true);

    const principal = createPrincipal({ name: "agent-d", type: "agent" });
    const { rawToken } = mintToken({
      principalId: principal.id, scopes: ["task:read"], zones: ["local"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    await fetch(`${url}/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: GOOD_ORIGIN, accept: "application/json" },
      body: JSON.stringify({ token: rawToken }),
    });
    await fetch(`${url}/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: GOOD_ORIGIN, accept: "application/json" },
      body: JSON.stringify({ token: "totally-wrong" }),
    });
    const boomRes = await fetch(`${url}/api/boom-service`, { headers: { authorization: `Bearer ${rawToken}`, origin: GOOD_ORIGIN } });
    expect(boomRes.status).toBe(500);
    const boomBody = await boomRes.json();
    expect(boomBody.error).toBe("Internal error");
    expect(typeof boomBody.requestId).toBe("string");

    const allOutput = [...logSpy.mock.calls, ...errSpy.mock.calls].map((c) => c.map((x) => String(x)).join(" ")).join("\n");
    expect(allOutput).not.toMatch(/aiqa_pat_[A-Za-z0-9_-]{10,}/);
    expect(allOutput).not.toMatch(/Bearer aiqa_pat_/);
    expect(allOutput).not.toMatch(/__Host-aiqa_session=[^\s"]+/);
    expect(allOutput).not.toContain(rawToken);
  } finally {
    API_ROUTES.length = originalLength;
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
}, 20000);

test("no-secrets-in-logs: service-mode startup never prints a token/secret", () => {
  const logSpy = spyOn(console, "log");
  const errSpy = spyOn(console, "error");
  try {
    const cfg = makeServiceConfig();
    const { server } = createServer({ port: 0, config: cfg });
    stop = () => server.stop(true);
    const allOutput = [...logSpy.mock.calls, ...errSpy.mock.calls].map((c) => c.map((x) => String(x)).join(" ")).join("\n");
    expect(allOutput).not.toContain(BOOTSTRAP_TOKEN);
    expect(allOutput).not.toMatch(/token/i);
  } finally {
    logSpy.mockRestore();
    errSpy.mockRestore();
  }
});

// --- 13: security headers spot-check -----------------------------------------------------------------

test("security headers present on a representative sample of response classes in both modes", async () => {
  const localTaskId = createTask(base(), "# T\n", { type: "bug" });
  const { server: localServer, url: localUrl, token: localToken } = createServer({ port: 0 });
  const localRes = await fetch(`${localUrl}/`);
  expect(localRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(localRes.headers.get("strict-transport-security")).toBeNull();
  const localSetCookie = localRes.headers.get("set-cookie") ?? "";
  expect(localSetCookie.toLowerCase()).not.toContain("secure");
  localServer.stop(true);
  void localTaskId; void localToken;

  const cfg = makeServiceConfig();
  const { server: svcServer, url: svcUrl } = createServer({ port: 0, config: cfg });
  const svcErrRes = await fetch(`${svcUrl}/api/board`, { headers: { origin: "http://evil.example" } });
  expect(svcErrRes.status).toBe(403);
  expect(svcErrRes.headers.get("x-content-type-options")).toBe("nosniff");
  expect(svcErrRes.headers.get("strict-transport-security")).not.toBeNull();
  const csp = svcErrRes.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
  svcServer.stop(true);
});

// --- 15: sign-in page --------------------------------------------------------------------------------

test("GET / with no session serves the sign-in form; with a valid session serves the board", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const noSession = await fetch(`${url}/`);
  const noSessionHtml = await noSession.text();
  expect(noSessionHtml).toContain("<form");
  expect(noSessionHtml).toMatch(/action="\/auth\/session"/);
  expect(noSessionHtml).toMatch(/name="token"/);
  expect(noSessionHtml).not.toContain('<div id="app"');

  const { cookies } = await signIn(url, BOOTSTRAP_TOKEN);
  const withSession = await fetch(`${url}/`, { headers: { cookie: cookies.join("; ") } });
  const withSessionHtml = await withSession.text();
  expect(withSessionHtml).toContain('<div id="app"');
});

// --- 16: /auth/session end to end ----------------------------------------------------------------------

test("/auth/session: bootstrap-token sign-in sets cookies and subsequently authenticates a legacy /api/board GET", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { cookies } = await signIn(url, BOOTSTRAP_TOKEN);
  expect(cookies.length).toBe(2);

  const board = await fetch(`${url}/api/board`, { headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN } });
  expect(board.status).toBe(200);
  const body = await board.json();
  expect(body.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).map((t: { id: string }) => t.id)).toContain(id);
});

test("/auth/session: PAT-based sign-in sets cookies and subsequently authenticates a legacy /api/board GET", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "agent-e", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id, scopes: ["task:read"], zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  const { cookies } = await signIn(url, rawToken);
  const board = await fetch(`${url}/api/board`, { headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN } });
  expect(board.status).toBe(200);
});

test("/auth/session: an invalid credential is rejected with 401", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: GOOD_ORIGIN, accept: "application/json" },
    body: JSON.stringify({ token: "not-a-real-token" }),
  });
  expect(res.status).toBe(401);
});

test("DELETE /auth/session clears cookies and requires CSRF like any other mutation", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);

  const noCsrf = await fetch(`${url}/auth/session`, {
    method: "DELETE", headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN },
  });
  expect(noCsrf.status).toBe(403);

  const withCsrf = await fetch(`${url}/auth/session`, {
    method: "DELETE",
    headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN, "X-Aiqa-Csrf": csrfToken ?? "" },
  });
  expect(withCsrf.status).toBe(200);

  // A copy of the cookie taken before logout must be dead too.
  const replay = await fetch(`${url}/api/board`, { headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN } });
  expect(replay.status).toBe(401);
});

// --- 17: revocation kills a live session immediately -------------------------------------------------

test("revoking a token invalidates any session it backed on the very next request, without waiting for session expiry", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "agent-f", type: "agent" });
  const { record, rawToken } = mintToken({
    principalId: principal.id, scopes: ["task:read"], zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  const { cookies } = await signIn(url, rawToken);
  const before = await fetch(`${url}/api/board`, { headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN } });
  expect(before.status).toBe(200);

  revokeToken(record.id);

  const after = await fetch(`${url}/api/board`, { headers: { cookie: cookies.join("; "), origin: GOOD_ORIGIN } });
  expect(after.status).toBe(401);
});

// --- 18: client (src/server/ui/api.ts) and server (session.ts's verifyCsrf) agree on the CSRF
// double-submit contract -- not just each tested in isolation. -----------------------------------

test("client CSRF contract: parseCsrfCookie extracts the same token verifyCsrf expects, and the header it feeds actually flips a real mutation from 403 to 200", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);
  const id = createTask(base(), "# T\n", { type: "bug" });

  const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);
  expect(csrfToken).not.toBeNull();

  // Simulate exactly what a real browser's `document.cookie` would contain: only the non-HttpOnly
  // CSRF cookie survives (the session cookie is HttpOnly and never visible to JS), joined the same
  // "a=1; b=2" way document.cookie is. Feed that straight into the shipped client helper
  // (src/server/ui/api.ts's parseCsrfCookie, the same sub-logic mutatingFetch's csrfCookieValue()
  // calls against the real document.cookie) rather than hand-rolling a second extraction strategy.
  const csrfCookieRaw = cookies.find((c) => /aiqa_csrf=/.test(c))!;
  const documentCookieShaped = csrfCookieRaw; // e.g. "__Host-aiqa_csrf=<token>"
  const clientExtractedToken = parseCsrfCookie(documentCookieShaped);
  expect(clientExtractedToken).toBe(csrfToken);

  const cookieHeader = cookies.join("; ");

  // Negative first: cookie present, X-Aiqa-Csrf header omitted -- today's (pre-fix) UI behavior.
  // This is the gap the fix closes: it must still 403, proving the header genuinely matters here.
  const withoutHeader = await fetch(`${url}/api/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: cookieHeader, origin: GOOD_ORIGIN },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(withoutHeader.status).toBe(403);

  // Positive: header set to the exact value the client's own parseCsrfCookie extracted from the
  // cookie -- i.e. exactly what mutatingFetch would send -- must be accepted.
  const withHeader = await fetch(`${url}/api/tasks/${id}/move`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      cookie: cookieHeader,
      origin: GOOD_ORIGIN,
      "X-Aiqa-Csrf": clientExtractedToken ?? "",
    },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(withHeader.status).toBe(200);
});

// --- 19: legacy /api/* now enforces per-route scopes (retrofit of the previously accepted B1
// "no scope checks" gap -- see docs/architecture/agent-work-ledger-plan.md Section 8 risk 7 and
// server.ts's checkRouteScope()). A PAT minted with only task:read must not be able to reach any
// legacy write/delete route it lacks scope for. --------------------------------------------------

test("legacy /api/* scope retrofit: a task:read-only PAT gets 403 on create/move/delete/project-delete", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const id = createTask(base(), "# T\n", { type: "bug" });

  const principal = createPrincipal({ name: "agent-read-only", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const authHeaders = { authorization: `Bearer ${rawToken}`, origin: GOOD_ORIGIN };

  const createRes = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ type: "feature", project: "p", title: "t", description: "d" }),
  });
  expect(createRes.status).toBe(403);

  const moveRes = await fetch(`${url}/api/tasks/${id}/move`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(moveRes.status).toBe(403);

  const deleteTaskRes = await fetch(`${url}/api/tasks/${id}`, { method: "DELETE", headers: authHeaders });
  expect(deleteTaskRes.status).toBe(403);

  const deleteProjectRes = await fetch(`${url}/api/projects/p`, { method: "DELETE", headers: authHeaders });
  expect(deleteProjectRes.status).toBe(403);
});

test("legacy /api/* scope retrofit: a full-scope PAT still succeeds on create/move/delete/project-delete", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const id = createTask(base(), "# T\n", { type: "bug" });

  const principal = createPrincipal({ name: "agent-full-scope", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id,
    scopes: [...SCOPES],
    zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const authHeaders = { authorization: `Bearer ${rawToken}`, origin: GOOD_ORIGIN };

  const createRes = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ type: "feature", project: "p", title: "t", description: "d" }),
  });
  expect(createRes.status).toBe(201);

  const moveRes = await fetch(`${url}/api/tasks/${id}/move`, {
    method: "POST",
    headers: { ...authHeaders, "content-type": "application/json" },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(moveRes.status).toBe(200);

  const deleteTaskRes = await fetch(`${url}/api/tasks/${id}`, { method: "DELETE", headers: authHeaders });
  expect(deleteTaskRes.status).toBe(200);

  const deleteProjectRes = await fetch(`${url}/api/projects/p`, { method: "DELETE", headers: authHeaders });
  expect(deleteProjectRes.status).toBe(200);
});

test("legacy /api/* hides foreign-zone task routes and project deletion like missing resources", async () => {
  const foreignTask = createTask(base(), "# T\n", { type: "bug" });
  getDb().query("UPDATE tasks SET zone='ops' WHERE id=?").run(foreignTask);
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "legacy-zone-reader", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id,
    scopes: [...SCOPES],
    zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  const headers = { authorization: `Bearer ${rawToken}`, origin: GOOD_ORIGIN };
  const routes: Array<{ method: "GET" | "POST" | "DELETE"; path: string; body?: string; contentType?: string }> = [
    { method: "GET", path: `/api/tasks/${foreignTask}` },
    { method: "DELETE", path: `/api/tasks/${foreignTask}` },
    { method: "GET", path: `/api/tasks/${foreignTask}/git` },
    { method: "GET", path: `/api/evidence/${foreignTask}/missing` },
    { method: "POST", path: `/api/tasks/${foreignTask}/evidence`, body: "not-png", contentType: "image/png" },
    { method: "POST", path: `/api/tasks/${foreignTask}/move`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/comment`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/pass`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/fail`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/done`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/priority`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/check`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/criteria`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/testplan`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/regression`, body: "{}", contentType: "application/json" },
    { method: "POST", path: `/api/tasks/${foreignTask}/parent`, body: "{}", contentType: "application/json" },
  ];
  for (const route of routes) {
    const request = (taskId: string) => fetch(`${url}${route.path.replace(foreignTask, taskId)}`, {
      method: route.method,
      headers: { ...headers, ...(route.contentType ? { "content-type": route.contentType } : {}) },
      ...(route.body !== undefined ? { body: route.body } : {}),
    });
    const [hidden, missing] = await Promise.all([request(foreignTask), request("QA-9999")]);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    expect(await hidden.json()).toEqual({ error: `Task not found: ${foreignTask}` });
    expect(await missing.json()).toEqual({ error: "Task not found: QA-9999" });
  }

  const hiddenProject = await fetch(`${url}/api/projects/p`, { method: "DELETE", headers });
  const missingProject = await fetch(`${url}/api/projects/unknown`, { method: "DELETE", headers });
  expect(hiddenProject.status).toBe(404);
  expect(missingProject.status).toBe(404);
  expect(await hiddenProject.json()).toEqual({ error: "Project not found: p" });
  expect(await missingProject.json()).toEqual({ error: "Project not found: unknown" });
  expect(getDb().query("SELECT id FROM tasks WHERE id=?").get(foreignTask)).not.toBeNull();
});


// --- F2: forwardedView() wiring end-to-end -- confirms the sign-in flow doesn't 500 / doesn't break
// when trust is configured, and that an untrusted (default) config simply ignores the header. The
// label itself is covered by the labelActorWithTailscale unit tests above (actor isn't exposed via
// any API response today, so there is nothing further to assert here on the label's content). -----

test("F2: trustTailscaleHeaders=true + a trusted loopback peer -- sign-in still succeeds with the tailscale-user-login header present", async () => {
  const cfg = makeServiceConfig({
    trustTailscaleHeaders: true,
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
  });
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: GOOD_ORIGIN,
      accept: "application/json",
      "tailscale-user-login": "alice@example.com",
    },
    body: JSON.stringify({ token: BOOTSTRAP_TOKEN }),
  });
  expect(res.status).toBe(200);
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  expect(setCookies.length).toBeGreaterThan(0);
});

test("F2: default config (trustTailscaleHeaders=false) -- the tailscale-user-login header is simply ignored and sign-in still succeeds normally", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const res = await fetch(`${url}/auth/session`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: GOOD_ORIGIN,
      accept: "application/json",
      "tailscale-user-login": "alice@example.com",
    },
    body: JSON.stringify({ token: BOOTSTRAP_TOKEN }),
  });
  expect(res.status).toBe(200);
  const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  expect(setCookies.length).toBeGreaterThan(0);
});

// --- F4: session-authenticated (cookie + CSRF header) DELETE /api/tasks/:id and
// DELETE /api/projects/:name, end to end. The bootstrap-derived session grants the full SCOPES set
// (src/server/security.ts's authenticateRequest, principalId === null branch), so this exercises the
// CSRF/Content-Length path rather than scope denial -- that's already covered by the bearer-PAT
// scope-retrofit tests above. Empirically, Bun's plain fetch() already sends "content-length: 0" on
// a bodyless DELETE (verified directly against a throwaway Bun.serve() instance), so the 411 gate
// (Step 7, "Content-Length required") is satisfied without setting the header explicitly here. -----

test("F4: session-authenticated DELETE /api/tasks/:id succeeds via cookie+CSRF and the task is genuinely gone afterward", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);
  const cookieHeader = cookies.join("; ");

  const del = await fetch(`${url}/api/tasks/${id}`, {
    method: "DELETE",
    headers: { cookie: cookieHeader, origin: GOOD_ORIGIN, "X-Aiqa-Csrf": csrfToken ?? "" },
  });
  expect(del.status).toBe(200);

  const after = await fetch(`${url}/api/tasks/${id}`, {
    headers: { cookie: cookieHeader, origin: GOOD_ORIGIN },
  });
  expect(after.status).toBe(404);
});

test("F4: session-authenticated DELETE /api/projects/:name succeeds via cookie+CSRF and the project's task is gone from the board afterward", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);
  const cookieHeader = cookies.join("; ");

  const del = await fetch(`${url}/api/projects/p`, {
    method: "DELETE",
    headers: { cookie: cookieHeader, origin: GOOD_ORIGIN, "X-Aiqa-Csrf": csrfToken ?? "" },
  });
  expect(del.status).toBe(200);

  const board = await fetch(`${url}/api/board`, { headers: { cookie: cookieHeader, origin: GOOD_ORIGIN } });
  expect(board.status).toBe(200);
  const body = await board.json();
  const ids = body.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).map((t: { id: string }) => t.id);
  expect(ids).not.toContain(id);
});

test("restricted service readers see only their zone in legacy aggregates and v1 projects and events", async () => {
  createTask({ ...base(), project: "visible" }, "# Visible\n", { type: "bug" });
  createTask({ ...base(), project: "hidden" }, "# Hidden secret\n", { type: "bug" }, undefined, "ops");
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "zone-aggregate-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read", "project:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${rawToken}` };
  for (const route of ["/api/board", "/api/search?q=Hidden", "/api/stats", "/api/v1/projects", "/api/v1/events"]) {
    const res = await fetch(`${url}${route}`, { headers });
    expect(res.status).toBe(200);
    const text = JSON.stringify(await res.json());
    expect(text).not.toContain("hidden");
    expect(text).not.toContain("Hidden secret");
    expect(text).not.toContain("principal.token.mint");
  }
});

test("restricted principals cannot attach or delete foreign-zone hierarchy members", async () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" }, undefined, "ops");
  const localParent = createTask({ ...base(), role: "epic" }, "# Local parent\n", { type: "bug" });
  const child = createTask({ ...base(), parent_id: localParent }, "# Child\n", { type: "bug" }, undefined, "ops");
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "zone-writer", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:create", "task:delete"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${rawToken}`, "content-type": "application/json" };
  const res = await fetch(`${url}/api/v1/tasks`, { method: "POST", headers, body: JSON.stringify({ type: "bug", project: "p", title: "Child", description: "test", parentId: parent }) });
  expect(res.status).toBe(404);
  const del = await fetch(`${url}/api/tasks/${localParent}?cascade=1`, { method: "DELETE", headers });
  expect(del.status).toBe(404);
  expect(getDb().query("SELECT id FROM tasks WHERE id=?").get(child)).not.toBeNull();
});

test("legacy creation rejects callers without access to its default zone", async () => {
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "zone-create-writer", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:create"], zones: ["ops"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const res = await fetch(`${url}/api/tasks`, { method: "POST", headers: { authorization: `Bearer ${rawToken}`, "content-type": "application/json" }, body: JSON.stringify({ type: "bug", project: "p", title: "Child", description: "test" }) });
  expect(res.status).toBe(403);
});

test("v1 patch cannot forge test results or persist hierarchy through projections", async () => {
  const id = createTask({ ...base(), risk: "medium" }, "# Task\n\n## Test Result\n- Result: pending\n", { type: "bug" });
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "patch-writer", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:update"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${rawToken}`, "content-type": "application/json" };
  const res = await fetch(`${url}/api/v1/tasks/${id}`, { method: "PATCH", headers, body: JSON.stringify({ body: "# Task\n\n## Test Result\n- Result: pass\n" }) });
  expect(res.status).toBe(200);
  const body = (getDb().query("SELECT body FROM tasks WHERE id=?").get(id) as { body: string }).body;
  expect(body).not.toContain("Result: pass");
  const hierarchy = await fetch(`${url}/api/v1/tasks/${id}`, { method: "PATCH", headers, body: JSON.stringify({ role: "epic" }) });
  expect(hierarchy.status).toBe(400);
});

test("zone authorization resolves a permitted legacy task ID", async () => {
  const id = createTask(base(), "# Aliased\n", { type: "bug" });
  getDb().query("UPDATE tasks SET legacy_id='OLD-0001' WHERE id=?").run(id);
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "alias-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const response = await fetch(`${url}/api/v1/tasks/OLD-0001`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(response.status).toBe(200);
});

test("task detail and legacy aggregates hide foreign-zone hierarchy information", async () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" });
  const child = createTask({ ...base(), parent_id: parent }, "# Hidden child\n", { type: "bug" }, undefined, "ops");
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "hierarchy-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  for (const route of [`/api/tasks/${parent}`, `/api/v1/tasks/${parent}`, "/api/board"]) {
    const res = await fetch(`${url}${route}`, { headers: { authorization: `Bearer ${rawToken}` } });
    expect(res.status).toBe(200);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain(child);
    expect(body).not.toContain("Hidden child");
  }
});

test("store creation enforces parent authorization inside its transaction", () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" }, undefined, "ops");
  const ctx = { requestId: "req", principalId: "p", actor: "agent", principalType: "agent" as const, scopes: ["task:create" as const], zones: ["local"] };
  expect(() => createTask({ ...base(), parent_id: parent }, "# Child\n", { type: "bug" }, ctx, "local")).toThrow();
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks WHERE parent_id=?").get(parent)).toEqual({ n: 0 });
});


test("store parent assignment enforces both task zones inside its transaction", () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" }, undefined, "ops");
  const child = createTask(base(), "# Child\n", { type: "bug" });
  const ctx = { requestId: "req", principalId: "p", actor: "agent", principalType: "agent" as const, scopes: ["task:update" as const], zones: ["local"] };
  expect(() => setParent(child, parent, ctx)).toThrow();
  expect((getDb().query("SELECT parent_id FROM tasks WHERE id=?").get(child) as { parent_id: string | null }).parent_id).toBeNull();
});

test("remote verification cannot claim trusted execution", async () => {
  const id = createTask(base(), "# Task\n", { type: "bug" });
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "untrusted-verifier", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["verification:write"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const response = await fetch(`${url}/api/v1/tasks/${id}/verifications`, { method: "POST", headers: { authorization: `Bearer ${rawToken}`, "content-type": "application/json" }, body: JSON.stringify({ command: "fake", exitCode: 0, trusted: true }) });
  expect(response.status).toBe(201);
  const row = getDb().query("SELECT COUNT(*) AS count FROM trusted_verification_runs t JOIN verification_runs v ON v.id=t.verification_id WHERE v.task_id=?").get(id) as { count: number };
  expect(row.count).toBe(0);
});

test("v1 responses hide a foreign-zone parent", async () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Hidden parent\n", { type: "bug" }, undefined, "ops");
  const child = createTask({ ...base(), risk: "medium", parent_id: parent }, "# Child\n", { type: "bug" });
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "hidden-parent-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read", "task:update"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${rawToken}`, "content-type": "application/json" };
  for (const [route, method, body] of [["/api/v1/tasks", "GET", undefined], [`/api/v1/tasks/${child}`, "PATCH", "{}"]] as const) {
    const response = await fetch(`${url}${route}`, { method, headers, body });
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).not.toContain(parent);
  }
});

test("task detail through an alias returns canonical identity and children", async () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" });
  const child = createTask({ ...base(), parent_id: parent }, "# Child\n", { type: "bug" });
  getDb().query("UPDATE tasks SET legacy_id='OLD-0001' WHERE id=?").run(parent);
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "alias-detail-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const response = await fetch(`${url}/api/v1/tasks/OLD-0001`, { headers: { authorization: `Bearer ${rawToken}` } });
  const body = await response.json();
  expect(body.data.id).toBe(parent);
  expect(body.children.map((item: { id: string }) => item.id)).toContain(child);
});


test("restricted legacy views retain visible dependency status", async () => {
  const dependency = createTask(base(), "# Dependency\n", { type: "bug" });
  const taskId = createTask(base(), "# Blocked\n", { type: "bug" });
  addDependency(taskId, dependency);
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "block-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${rawToken}` };
  const board = await (await fetch(`${url}/api/board`, { headers })).json();
  expect(board.columns.flatMap((c: { tasks: Array<{ id: string; blocked: boolean }> }) => c.tasks).find((t: { id: string }) => t.id === taskId).blocked).toBe(true);
  const search = await (await fetch(`${url}/api/search?q=Blocked`, { headers })).json();
  expect(search.results.find((t: { id: string }) => t.id === taskId).blocked).toBe(true);
});

test("zone-restricted principals cannot mutate unzoned papercuts", async () => {
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "papercut-writer", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:create", "task:update"], zones: ["ops"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  for (const action of ["resolve", "ignore", "promote"]) {
    const response = await fetch(`${url}/api/papercuts/PC-0001/${action}`, { method: "POST", headers: { authorization: `Bearer ${rawToken}`, "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(403);
  }
});

test("restricted board reads visibility and task bodies from one snapshot during a zone change", () => {
  const id = createTask(base(), "# Old visible body\n", { type: "bug" });
  const db = getDb();
  const other = new Database(path.join(tmpHome, "aiqa.sqlite"));
  const original = db.query.bind(db);
  let changed = false;
  const querySpy = spyOn(db, "query").mockImplementation(((sql: string) => {
    if (!changed && sql.startsWith("SELECT * FROM tasks")) {
      changed = true;
      other.query("UPDATE tasks SET zone='ops', body='# New hidden body' WHERE id=?").run(id);
    }
    return original(sql);
  }) as typeof db.query);
  try {
    const ctx = { requestId: "req", principalId: "p", actor: "agent", principalType: "agent" as const, scopes: ["task:read" as const], zones: ["local"] };
    const result = getBoard(undefined, ctx);
    expect(changed).toBe(true);
    expect(JSON.stringify(result.json)).not.toContain("New hidden body");
  } finally {
    querySpy.mockRestore();
    other.close();
  }
});

test("evidence can be fetched using a task's legacy ID", async () => {
  const id = createTask(base(), "# Task\n", { type: "bug" });
  getDb().query("UPDATE tasks SET legacy_id='OLD-0001' WHERE id=?").run(id);
  const evidenceDir = evidenceTaskDir(id);
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, "evidence-0001.png"), Buffer.from([1, 2, 3]));
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "alias-evidence-reader", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const response = await fetch(`${url}/api/evidence/OLD-0001/evidence-0001.png`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(response.status).toBe(200);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([1, 2, 3]);
});

test("v1 evidence upload through an alias lists the saved canonical file", async () => {
  const id = createTask(base(), "# Task\n\n## Evidence\n", { type: "bug" });
  getDb().query("UPDATE tasks SET legacy_id='OLD-0001' WHERE id=?").run(id);
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "alias-evidence-writer", type: "agent" });
  const { rawToken } = mintToken({ principalId: principal.id, scopes: ["evidence:write"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const response = await fetch(`${url}/api/v1/tasks/OLD-0001/evidence`, { method: "POST", headers: { authorization: `Bearer ${rawToken}`, "content-type": "image/png" }, body: png });
  expect(response.status).toBe(201);
  const body = await response.json();
  expect(body.evidence).toEqual(["evidence-0001.png"]);
});

test("bootstrap service cannot review or complete daemon-attributed historical work", async () => {
  const { execFileSync } = await import("node:child_process");
  const { runMove } = await import("../../src/commands/move");
  const { setTaskPolicy, loadTask } = await import("../../src/core/store");
  const { submitReview } = await import("../../src/core/reviews");
  const repo = path.join(tmpHome, "repo");
  fs.mkdirSync(repo);
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@example.com"]);
  fs.writeFileSync(path.join(repo, "a"), "a");
  execFileSync("git", ["-C", repo, "add", "."]);
  execFileSync("git", ["-C", repo, "commit", "-qm", "init"]);
  const id = createTask({ ...base(), repo }, "# Task\n", {});
  const previousActor = process.env.AIQA_ACTOR;
  process.env.AIQA_ACTOR = "daemon";
  try {
    runMove(id, "ready_for_ai"); runMove(id, "in_progress"); runMove(id, "ready_for_manual_test");
    const db = getDb();
    const local = { requestId: "local", principalId: null, actor: "old-reviewer", principalType: "human" as const, scopes: SCOPES, zones: ["*"] };
    const review = submitReview(db, id, local, { verdict: "approved" });
    const event = db.query("SELECT id, detail FROM events WHERE command='review.submit' AND task_id=? ORDER BY id DESC LIMIT 1").get(id) as { id: number; detail: string };
    const detail = JSON.parse(event.detail); delete detail.review_origin;
    db.query("UPDATE events SET detail=? WHERE id=?").run(JSON.stringify(detail), event.id);
    db.query("UPDATE tasks SET status='ready_for_final_review' WHERE id=?").run(id);
    setTaskPolicy(id, { requireIndependentReviewer: true });
    const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
    stop = () => server.stop(true);
    const { cookies, csrfToken } = await signIn(url, BOOTSTRAP_TOKEN);
    const headers = { cookie: cookies.join("; "), origin: GOOD_ORIGIN, "x-aiqa-csrf": csrfToken!, "content-type": "application/json" };
    const reviewResponse = await fetch(`${url}/api/v1/tasks/${id}/reviews`, { method: "POST", headers, body: JSON.stringify({ verdict: "approved" }) });
    expect(reviewResponse.status).toBe(400);
    expect(JSON.stringify(await reviewResponse.json())).toMatch(/cannot determine.*implement/i);
    const doneResponse = await fetch(`${url}/api/v1/tasks/${id}/complete`, { method: "POST", headers, body: "{}" });
    expect(doneResponse.status).toBe(400);
    expect(JSON.stringify(await doneResponse.json())).toMatch(/cannot determine authenticated implementer/i);
    expect(loadTask(id).data.status).toBe("ready_for_final_review");
    expect(review.id).toBeTruthy();
  } finally {
    if (previousActor === undefined) delete process.env.AIQA_ACTOR; else process.env.AIQA_ACTOR = previousActor;
  }
});
