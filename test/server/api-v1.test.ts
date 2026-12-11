import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { createServer } from "../../src/server/server";
import { deniesAdminViaSharedToken, type V1RouteDef } from "../../src/server/api-v1";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken, revokeToken } from "../../src/core/principals";
import { __closeCachedDbForTests } from "../../src/core/db";
import { createTask, loadTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import { SCOPES, type Scope } from "../../src/core/context";

let tmpHome: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-"));
  process.env.AIQA_HOME = tmpHome;
});
afterEach(() => {
  stop?.(); stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function base() {
  const at = nowIso();
  return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at };
}

const BOOTSTRAP_TOKEN = "bootstrap-v1-secret";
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

function mintPrincipal(name: string, scopes: Scope[]) {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({
    principalId: principal.id,
    scopes,
    zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
}

// --- 1/2: whoami + PAT lifecycle -----------------------------------------------------------------

test("GET /api/v1/whoami with a real minted PAT returns its actual principalId/scopes/zones", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "whoami-agent", type: "agent" });
  const { rawToken } = mintToken({
    // Phase 10 (commit 4): mintToken now validates zone slugs against the fixed ZONES vocabulary
    // -- "staging" was never a real ZONES member, updated to "ops" (a real member distinct from
    // "local") to keep testing "more than one granted zone" without tripping that new validation.
    principalId: principal.id, scopes: ["task:read", "task:transition"], zones: ["local", "ops"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });

  const res = await fetch(`${url}/api/v1/whoami`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.principalId).toBe(principal.id);
  expect(body.principalType).toBe("agent");
  expect(body.scopes.sort()).toEqual(["task:read", "task:transition"].sort());
  expect(body.zones.sort()).toEqual(["local", "ops"].sort());
});

test("a revoked PAT on /api/v1/whoami -> 401", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "revoked-agent", type: "agent" });
  const { record, rawToken } = mintToken({
    principalId: principal.id, scopes: ["task:read"], zones: ["local"],
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
  revokeToken(record.id);

  const res = await fetch(`${url}/api/v1/whoami`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(res.status).toBe(401);
});

test("an expired PAT on /api/v1/whoami -> 401", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const principal = createPrincipal({ name: "expiring-agent", type: "agent" });
  const { rawToken } = mintToken({
    principalId: principal.id, scopes: ["task:read"], zones: ["local"],
    expiresAt: new Date(Date.now() + 1000).toISOString(),
  });
  await new Promise((r) => setTimeout(r, 1100));

  const res = await fetch(`${url}/api/v1/whoami`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(res.status).toBe(401);
});

// --- 7: whoami reachable in local mode via the shared token ---------------------------------------

test("/api/v1/whoami is reachable in LOCAL mode via the shared token, returning the full SCOPES set and principalId: null", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const res = await fetch(`${url}/api/v1/whoami`, { headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.principalId).toBeNull();
  expect(body.scopes.sort()).toEqual([...SCOPES].sort());
  expect(body.zones).toEqual(["*"]);
});

// --- 5: GET /api/v1/tasks/:id -----------------------------------------------------------------------

test("GET /api/v1/tasks/:id with task:read succeeds; without it -> 403; unknown id -> 404", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken: withRead } = mintPrincipal("reader", ["task:read"]);
  const ok = await fetch(`${url}/api/v1/tasks/${id}`, { headers: { authorization: `Bearer ${withRead}` } });
  expect(ok.status).toBe(200);
  const okBody = await ok.json();
  expect(okBody.data.id).toBe(id);

  const { rawToken: withoutRead } = mintPrincipal("non-reader", ["task:transition"]);
  const forbidden = await fetch(`${url}/api/v1/tasks/${id}`, { headers: { authorization: `Bearer ${withoutRead}` } });
  expect(forbidden.status).toBe(403);

  const notFound = await fetch(`${url}/api/v1/tasks/QA-9999`, { headers: { authorization: `Bearer ${withRead}` } });
  expect(notFound.status).toBe(404);
});

// --- 3/4: POST /api/v1/tasks/:id/move ---------------------------------------------------------------

test("PAT lacking task:transition on POST /api/v1/tasks/:id/move -> 403", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-transition", ["task:read"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ status: "ready_for_ai" }),
  });
  expect(res.status).toBe(403);
});

test("a stale expectedVersion on POST /api/v1/tasks/:id/move -> 409 with the same VersionConflictError response shape used elsewhere", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("mover", ["task:transition"]);

  // Bump the real version to 2 first via the legacy route (mirrors a concurrent writer).
  const first = await fetch(`${url}/api/v1/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ status: "ready_for_ai" }),
  });
  expect(first.status).toBe(200);
  expect(loadTask(id).data.version).toBe(2);

  const stale = await fetch(`${url}/api/v1/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ status: "in_progress", expectedVersion: 1 }),
  });
  expect(stale.status).toBe(409);
  const body = await stale.json();
  expect(body.code).toBe("version_conflict");
  expect(body.taskId).toBe(id);
  expect(body.expectedVersion).toBe(1);
  expect(body.actualVersion).toBe(2);
  expect(typeof body.error).toBe("string");
});

test("a matching expectedVersion on POST /api/v1/tasks/:id/move succeeds, and omitting it behaves like the legacy move (no CAS)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("mover-2", ["task:transition"]);

  const withVersion = await fetch(`${url}/api/v1/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ status: "ready_for_ai", expectedVersion: 1 }),
  });
  expect(withVersion.status).toBe(200);
  expect(loadTask(id).data.status).toBe("ready_for_ai");

  const withoutVersion = await fetch(`${url}/api/v1/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(withoutVersion.status).toBe(200);
  expect(loadTask(id).data.status).toBe("in_progress");
});

// --- 6: B6 admin-scope carve-out ---------------------------------------------------------------------

test("B6 unit: deniesAdminViaSharedToken denies shared-token auth on an admin:*-scoped route, even though localHumanContext() grants every scope", () => {
  const adminRoute: Pick<V1RouteDef, "requiredScope"> = { requiredScope: "admin:principals" };
  expect(deniesAdminViaSharedToken(adminRoute, "shared-token")).toBe(true);
  expect(deniesAdminViaSharedToken({ requiredScope: "admin:tokens" }, "shared-token")).toBe(true);
  expect(deniesAdminViaSharedToken({ requiredScope: "admin:policies" }, "shared-token")).toBe(true);

  // A non-admin scope, or a non-shared-token auth kind, is never denied by this predicate.
  expect(deniesAdminViaSharedToken({ requiredScope: "task:read" }, "shared-token")).toBe(false);
  expect(deniesAdminViaSharedToken(adminRoute, "bearer")).toBe(false);
  expect(deniesAdminViaSharedToken(adminRoute, "session")).toBe(false);
  expect(deniesAdminViaSharedToken({ requiredScope: null }, "shared-token")).toBe(false);
});

test("B6 e2e: a temporary admin:*-scoped /api/v1 route is denied (403) for local-mode shared-token auth", async () => {
  // API_V1_ROUTES currently ships no admin:*-scoped route (none is needed until Phase 13), so this
  // pushes a temporary one onto the live table for the duration of the test, mirroring the
  // temporary-route pattern serve.e2e.test.ts/local-mode-regression.test.ts already use for their
  // own ad hoc route tests.
  const apiV1 = await import("../../src/server/api-v1");
  const originalLength = apiV1.API_V1_ROUTES.length;
  apiV1.API_V1_ROUTES.push({
    method: "GET",
    pattern: /^\/api\/v1\/admin-temp-test$/,
    requiredScope: "admin:principals",
    name: "GET /api/v1/admin-temp-test",
    idempotency: "off",
    handler: () => ({ status: 200, json: { ok: true } }),
  });
  try {
    const { server, url, token } = createServer({ port: 0 });
    stop = () => server.stop(true);
    const res = await fetch(`${url}/api/v1/admin-temp-test`, { headers: { "X-Aiqa-Token": token } });
    expect(res.status).toBe(403);
  } finally {
    apiV1.API_V1_ROUTES.length = originalLength;
  }
});

// --- 404/405 on the v1 surface ------------------------------------------------------------------------

test("an unknown /api/v1 path -> 404; a known path with the wrong verb -> 405 with Allow", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const missing = await fetch(`${url}/api/v1/does-not-exist`, { headers: { "X-Aiqa-Token": token } });
  expect(missing.status).toBe(404);

  const wrongVerb = await fetch(`${url}/api/v1/whoami`, { method: "POST", headers: { "X-Aiqa-Token": token } });
  expect(wrongVerb.status).toBe(405);
  expect(wrongVerb.headers.get("allow")).toBe("GET");
});
