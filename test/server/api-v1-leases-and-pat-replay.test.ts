import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server/server";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { __clearLeaseClaimReplaysForTests } from "../../src/server/idempotency";
import { withIdempotency } from "../../src/server/idempotency";
import { localHumanContext } from "../../src/core/context";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-wave2-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  stop?.();
  stop = null;
  __closeCachedDbForTests();
  __clearLeaseClaimReplaysForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const ORIGIN = "http://good.example";

function config(overrides?: Partial<ServerConfig>): ServerConfig {
  return {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: [ORIGIN],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex("wave2-bootstrap"),
    allowInsecureCookies: false,
    ...overrides,
  };
}

function task(): string {
  const at = nowIso();
  return createTask({
    type: "bug", project: "wave2", status: "backlog", risk: "medium", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  }, "# Wave 2\n", { type: "bug" });
}

function pat(name: string, scopes: Parameters<typeof mintToken>[0]["scopes"]): string {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({ principalId: principal.id, scopes, zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() }).rawToken;
}

test("legacy task visibility checks validate malformed ids before returning not-found", async () => {
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  const token = pat("wave2-delete", ["task:delete"]);

  const response = await fetch(`${started.url}/api/tasks/not-a-task`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "Invalid task id: not-a-task" });
});

test("fresh PAT mint returns a usable aiqa_pat token while replay and storage stay sanitized", async () => {
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  const admin = pat("wave2-token-admin", ["admin:tokens"]);
  const principal = createPrincipal({ name: "wave2-token-target", type: "agent" });
  const headers = { authorization: `Bearer ${admin}`, "content-type": "application/json", "Idempotency-Key": "wave2-mint" };
  const body = JSON.stringify({ scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });

  const first = await fetch(`${started.url}/api/v1/principals/${principal.id}/tokens`, { method: "POST", headers, body });
  const firstBody = await first.json() as Record<string, unknown>;
  expect(first.status).toBe(201);
  expect(typeof firstBody.token).toBe("string");
  expect(String(firstBody.token).startsWith("aiqa_pat_")).toBe(true);

  const replay = await fetch(`${started.url}/api/v1/principals/${principal.id}/tokens`, { method: "POST", headers, body });
  const replayBody = await replay.json() as Record<string, unknown>;
  expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
  expect(replayBody.token).toBeUndefined();
  expect(replayBody.secretShownOnce).toBe(true);
  expect(JSON.stringify(replayBody)).not.toContain(String(firstBody.token));
});

test("lease replay fails loudly when the one-time token is unavailable after a restart", async () => {
  const id = task();
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  const token = pat("wave2-claimer", ["lease:claim"]);
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json", "Idempotency-Key": "wave2-claim" };
  const body = JSON.stringify({});

  const first = await fetch(`${started.url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(first.status).toBe(200);
  const leaseToken = (await first.json()).leaseToken as string;
  expect(leaseToken.startsWith("aiqa_lease_")).toBe(true);
  const stored = getDb().query("SELECT response_body FROM idempotency_records WHERE idempotency_key = ?").get("wave2-claim") as { response_body: string };
  expect(stored.response_body).not.toContain(leaseToken);

  __clearLeaseClaimReplaysForTests();
  const replay = await fetch(`${started.url}/api/v1/tasks/${id}/claim`, { method: "POST", headers, body });
  expect(replay.status).toBe(409);
  const replayBody = await replay.json();
  expect(replayBody.code).toBe("lease_claim_replay_unavailable");
  expect(replayBody.error).toMatch(/re-claim.*Idempotency-Key/i);
  expect(JSON.stringify(replayBody)).not.toContain(leaseToken);
});

test("after a restart the lease holder recovers with a new key: same lease, rotated token, old token dead", async () => {
  const id = task();
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  const token = pat("wave2-recoverer", ["lease:claim", "lease:heartbeat"]);
  const claim = (key: string) => fetch(`${started.url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({}),
  });
  const heartbeat = (leaseId: string, leaseToken: string) => fetch(`${started.url}/api/v1/leases/${leaseId}/heartbeat`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ leaseToken }),
  });

  const first = await (await claim("wave2-before-restart")).json() as { leaseId: string; leaseToken: string };
  __clearLeaseClaimReplaysForTests(); // the process-local raw token is gone, as after a restart

  const recovered = await claim("wave2-after-restart");
  expect(recovered.status).toBe(200);
  const recoveredBody = await recovered.json() as { leaseId: string; leaseToken: string };
  expect(recoveredBody.leaseId).toBe(first.leaseId);
  expect(recoveredBody.leaseToken).not.toBe(first.leaseToken);

  expect((await heartbeat(first.leaseId, first.leaseToken)).status).toBe(403);
  expect((await heartbeat(first.leaseId, recoveredBody.leaseToken)).status).toBe(200);
});

test("after the lease token rotates, replaying an earlier claim key returns 409 instead of the dead token", async () => {
  const id = task();
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  const token = pat("wave2-rotator", ["lease:claim"]);
  const claim = (key: string) => fetch(`${started.url}/api/v1/tasks/${id}/claim`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({}),
  });

  expect((await claim("rot-k1")).status).toBe(200);
  expect((await claim("rot-k2")).status).toBe(200); // same principal: rotates the token
  const replay = await claim("rot-k1");
  expect(replay.status).toBe(409);
  const replayBody = await replay.json();
  expect(replayBody.code).toBe("lease_claim_replay_unavailable");
  expect(replayBody.leaseToken).toBeUndefined();
});

test("lease replay stores no raw token and reports an unavailable process-local secret", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const url = new URL("http://localhost/api/v1/tasks/QA-0001/claim");
  const makeRequest = () => new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": "direct-wave2-claim" },
    body: "{}",
  });
  const rawToken = "aiqa_lease_direct-test";
  const first = await withIdempotency(db, ctx, "POST /api/v1/tasks/:id/claim", "required", makeRequest(), url, () => ({
    status: 200,
    json: { leaseId: "LEASE-0001", leaseToken: rawToken },
  }));
  expect(first.status).toBe(200);
  const stored = db.query("SELECT response_body FROM idempotency_records WHERE idempotency_key = ?").get("direct-wave2-claim") as { response_body: string };
  expect(stored.response_body).not.toContain(rawToken);

  __clearLeaseClaimReplaysForTests();
  const replay = await withIdempotency(db, ctx, "POST /api/v1/tasks/:id/claim", "required", makeRequest(), url, () => {
    throw new Error("replay must not execute");
  });
  expect(replay.status).toBe(409);
  expect((replay.json as { code: string }).code).toBe("lease_claim_replay_unavailable");
});

test("v1 evidence uses maxEvidenceBytes instead of maxJsonBytes", async () => {
  const id = task();
  const started = createServer({ port: 0, config: config({ maxJsonBytes: 1024 * 1024, maxEvidenceBytes: 2 * 1024 * 1024 }) });
  stop = () => started.server.stop(true);
  const token = pat("wave2-evidence", ["evidence:write"]);

  const response = await fetch(`${started.url}/api/v1/tasks/${id}/evidence`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "image/png" },
    body: Buffer.alloc(1024 * 1024 + 1),
  });

  expect(response.status).not.toBe(413);
  expect(response.status).toBe(400);
});

test("/auth/session rejects an oversized body before parsing credentials", async () => {
  const started = createServer({ port: 0, config: config({ maxJsonBytes: 64 }) });
  stop = () => started.server.stop(true);

  const response = await fetch(`${started.url}/auth/session`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ token: "x".repeat(128) }),
  });

  expect(response.status).toBe(413);
  expect((await response.json()).error).toBe("Request body too large");
});
