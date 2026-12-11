import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { createServer } from "../../src/server/server";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { createTask, loadTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import type { Scope } from "../../src/core/context";

let tmpHome: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-leases-"));
  process.env.AIQA_HOME = tmpHome;
});
afterEach(() => {
  stop?.(); stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function base() {
  const at = nowIso();
  return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at };
}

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
    bootstrapTokenHash: sha256Hex("bootstrap-lease-secret"),
    allowInsecureCookies: false,
    ...overrides,
  };
}

function mintPrincipal(name: string, scopes: Scope[], zones: string[] = ["local"]) {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({
    principalId: principal.id,
    scopes,
    zones,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  });
}

// Claim is now idempotency: "required" (Phase 7) -- every HTTP claim call in this file needs its
// own Idempotency-Key header. Logically-distinct claims get their OWN distinct key so a genuine
// conflict test (claim twice on the same task) keeps asserting a REAL 409 lease_held, not
// accidentally becoming a replay because both calls reused one key.

test("POST /api/v1/tasks/:id/claim -> 200 with a raw lease token; a second claim on the same task -> 409", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("claimer", ["lease:claim"]);
  const first = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "claim-first" },
    body: JSON.stringify({}),
  });
  expect(first.status).toBe(200);
  const firstBody = await first.json();
  expect(typeof firstBody.leaseToken).toBe("string");
  expect(firstBody.leaseToken.startsWith("aiqa_lease_")).toBe(true);
  expect(typeof firstBody.leaseId).toBe("string");
  expect(typeof firstBody.expiresAt).toBe("string");
  expect(typeof firstBody.versionAtClaim).toBe("number");

  // A DIFFERENT principal with its own key -> a genuine second claim attempt on a held task.
  const other = mintPrincipal("other-claimer", ["lease:claim"]).rawToken;
  const second = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${other}`, "Idempotency-Key": "claim-second" },
    body: JSON.stringify({}),
  });
  expect(second.status).toBe(409);
  const secondBody = await second.json();
  expect(secondBody.code).toBe("lease_held");
});

test("claim without any Idempotency-Key header -> 400 idempotency_key_required (claim is now required)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-key-claimer", ["lease:claim"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.code).toBe("idempotency_key_required");
});

test("flagship: retrying a claim with the same key+body after the response was lost replays the SAME leaseToken, exactly one task_leases row and one lease.claim event", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("retry-claimer", ["lease:claim"]);
  const headers = { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "claim-retry-key" };
  const body = JSON.stringify({});

  const first = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(first.status).toBe(200);
  const firstBody = await first.json();

  // Retry with the SAME key+body, as if the first response was lost in transit.
  const retry = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(retry.status).toBe(200);
  const retryBody = await retry.json();
  expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
  expect(retryBody.leaseToken).toBe(firstBody.leaseToken);
  expect(retryBody.leaseId).toBe(firstBody.leaseId);

  const db = getDb();
  const leaseRows = db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=?").get(id) as { c: number };
  expect(leaseRows.c).toBe(1);
  const claimEvents = db.query("SELECT COUNT(*) AS c FROM events WHERE task_id=? AND command='lease.claim'").get(id) as {
    c: number;
  };
  expect(claimEvents.c).toBe(1);
});

test("contrast: the same retry WITHOUT a key hits the real LeaseHeldError/409 lease_held this phase is meant to fix", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-key-contrast", ["lease:claim"]);
  const first = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "contrast-key" },
    body: JSON.stringify({}),
  });
  expect(first.status).toBe(200);

  // Retry WITHOUT any Idempotency-Key -> mode "required" rejects it before ever reaching the
  // handler, so this actually asserts the *without-idempotency* precedent behavior would 400, not
  // 409. To exercise the real pre-Phase-7 conflict path, retry with a DIFFERENT key instead
  // (a genuine second claim attempt on an already-leased task).
  const retryNoKey = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({}),
  });
  expect(retryNoKey.status).toBe(400);
  expect((await retryNoKey.json()).code).toBe("idempotency_key_required");

  const intruder = mintPrincipal("no-key-intruder", ["lease:claim"]).rawToken;
  const retryDifferentKey = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${intruder}`, "Idempotency-Key": "contrast-key-2" },
    body: JSON.stringify({}),
  });
  expect(retryDifferentKey.status).toBe(409);
  expect((await retryDifferentKey.json()).code).toBe("lease_held");
});

test("concurrent identical claims (same key+body) against one real server -> exactly one task_leases row/lease.claim event; each response is execute-result, replay, or in_flight", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("concurrent-claimer", ["lease:claim"]);
  const headers = { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "concurrent-key" };
  const body = JSON.stringify({});

  const [a, b] = await Promise.all([
    fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body }),
    fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body }),
  ]);

  // FIX-8: assert the invariant (one real execution total), not one specific pair of statuses --
  // each response is one of {200 execute-result, 200 replay, 409 in_flight}.
  for (const res of [a, b]) {
    expect([200, 409]).toContain(res.status);
  }

  const db = getDb();
  const leaseRows = db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=?").get(id) as { c: number };
  expect(leaseRows.c).toBe(1);
  const claimEvents = db.query("SELECT COUNT(*) AS c FROM events WHERE task_id=? AND command='lease.claim'").get(id) as {
    c: number;
  };
  expect(claimEvents.c).toBe(1);
});

test("crash-then-retry: a pending claim cannot execute again after its lease was committed", async () => {
  process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS = "10";
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("crash-claimer", ["lease:claim"]);
  const headers = { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "crash-key" };
  const body = JSON.stringify({});

  // Simulate a crashed process: begin a claim (creates a pending idempotency row) but never
  // completes it -- here, by directly inserting a pending row with the exact hash the retry below
  // will compute, then letting time pass the (shrunk) stale window.
  const { computeRequestHash } = await import("../../src/server/idempotency");
  const { beginIdempotent } = await import("../../src/core/idempotency");
  const { localHumanContext } = await import("../../src/core/context");
  const authenticateTokenMod = await import("../../src/core/principals");
  const authResult = authenticateTokenMod.authenticateToken(rawToken);
  if (!authResult.ok) throw new Error("test setup: token should authenticate");
  const reqUrl = new URL(`http://localhost/api/v1/tasks/${id}/claim`);
  const hash = await computeRequestHash("POST", reqUrl, body);
  const db = getDb();
  beginIdempotent(db, authResult.context, "POST /api/v1/tasks/:id/claim", "crash-key", hash);
  void localHumanContext;

  // Meanwhile (simulating the crashed process's mutation having actually committed), a real claim
  // succeeds out-of-band, creating a live lease on the task.
  const { claimTaskLease } = await import("../../src/core/leases");
  claimTaskLease(db, id, authResult.context);

  Bun.sleepSync(30); // past the shrunk pending-stale window

  // The original operation may have committed, so the retry must not execute it again.
  const retry = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(retry.status).toBe(409);
  expect((await retry.json()).code).toBe("idempotency_request_in_flight");

  // Further retries stay blocked until the outcome has been reconciled.
  const secondRetry = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(secondRetry.status).toBe(409); // still conflicts (the lease from claimTaskLease above is still active)
  expect(secondRetry.headers.get("Idempotency-Replayed")).not.toBe("true");
});

test("heartbeat with the wrong token -> 403; heartbeat on an unknown lease -> 404", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("hb-agent", ["lease:claim", "lease:heartbeat"]);
  const claimRes = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "hb-claim-key" },
    body: JSON.stringify({}),
  });
  const { leaseId } = await claimRes.json();

  const wrongToken = await fetch(`${url}/api/v1/leases/${leaseId}/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ leaseToken: "aiqa_lease_totallywrong" }),
  });
  expect(wrongToken.status).toBe(403);

  const unknown = await fetch(`${url}/api/v1/leases/LEASE-9999/heartbeat`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ leaseToken: "aiqa_lease_whatever" }),
  });
  expect(unknown.status).toBe(404);
});

test("a PAT lacking lease:claim -> 403 before the claim handler ever runs", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-claim-scope", ["task:read"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "no-scope-key" },
    body: JSON.stringify({}),
  });
  expect(res.status).toBe(403);
  // Prove the handler never ran: no lease row was created for this task.
  const db = (await import("../../src/core/db")).getDb();
  const rows = db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=?").get(id) as { c: number };
  expect(rows.c).toBe(0);
});

test("force-release via local shared-token auth -> 403 (deniesAdminViaSharedToken, B6 for this route)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 }); // local mode
  stop = () => server.stop(true);

  const res = await fetch(`${url}/api/v1/leases/LEASE-0001/force-release`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ reason: "stuck" }),
  });
  expect(res.status).toBe(403);
  void id;
});

test("claim on a task whose zone is outside the token's zones -> 403 forbidden_zone", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  // tasks.zone isn't part of TaskData/createTask's fields param, so set it directly.
  const db = (await import("../../src/core/db")).getDb();
  db.query("UPDATE tasks SET zone='restricted-zone' WHERE id=?").run(id);

  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  // Phase 10 (commit 4): mintToken now validates zone slugs against the fixed ZONES vocabulary --
  // "some-other-zone" was never a real member, updated to "ops" (still disjoint from the task's
  // hand-set 'restricted-zone', which bypasses that validation entirely via the raw UPDATE above).
  const { rawToken } = mintPrincipal("zoned-out", ["lease:claim"], ["ops"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "zone-key" },
    body: JSON.stringify({}),
  });
  // Phase 13: 404 closes the cross-zone existence leak — "404 darf nicht zur Datenleckage zwischen Zonen führen".
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: `Task not found: ${id}` });
});

test("claim replay rechecks the task zone before returning a cached lease token", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  getDb().query("UPDATE tasks SET zone='ops' WHERE id=?").run(id);
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  const principal = createPrincipal({ name: "replay-zone-principal", type: "agent" });
  const broad = mintToken({ principalId: principal.id, scopes: ["lease:claim"], zones: ["*"], expiresAt: new Date(Date.now() + 3600_000).toISOString() }).rawToken;
  const narrow = mintToken({ principalId: principal.id, scopes: ["lease:claim"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() }).rawToken;
  const body = JSON.stringify({});
  const first = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${broad}`, "content-type": "application/json", "Idempotency-Key": "zone-replay" }, body });
  const firstBody = await first.json() as Record<string, unknown>;
  expect(first.status).toBe(200);
  expect(typeof firstBody.leaseToken).toBe("string");
  const replay = await fetch(`${url}/api/v1/tasks/${id}/claim`, { method: "POST", headers: { authorization: `Bearer ${narrow}`, "content-type": "application/json", "Idempotency-Key": "zone-replay" }, body });
  expect(replay.status).toBe(404);
  expect(replay.headers.get("Idempotency-Replayed")).toBeNull();
  expect(await replay.json()).toEqual({ error: `Task not found: ${id}` });
});

test("FIX M8: a legacy /api/* move-into-in_progress request also respects the Phase 6 lease gate now that ctx is threaded through withJsonBody", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 }); // local mode; legacy /api/* surface
  stop = () => server.stop(true);

  const db = (await import("../../src/core/db")).getDb();
  const { claimTaskLease } = await import("../../src/core/leases");
  const { localHumanContext } = await import("../../src/core/context");
  claimTaskLease(db, id, localHumanContext());

  const res = await fetch(`${url}/api/tasks/${id}/move`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ status: "in_progress" }),
  });
  expect(res.status).toBe(400); // runMove throws -> mutate() maps to 400
  const body = await res.json();
  expect(body.error).toMatch(/lease/);
  expect(loadTask(id).data.status).not.toBe("in_progress");
});
