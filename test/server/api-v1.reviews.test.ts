import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { createServer } from "../../src/server/server";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import type { Scope } from "../../src/core/context";

let tmpHome: string;
let repoDir: string;
let stop: (() => void) | null = null;

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-reviews-repo-"));
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-reviews-"));
  process.env.AIQA_HOME = tmpHome;
  repoDir = initRepo();
});
afterEach(() => {
  stop?.(); stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
});

function base() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: repoDir, branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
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
    bootstrapTokenHash: sha256Hex("bootstrap-reviews-secret"),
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

test("missing review:submit scope on POST /api/v1/tasks/:id/reviews -> 403", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-submit", ["task:read"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ verdict: "approved" }),
  });
  expect(res.status).toBe(403);
});

test("a forbidden zone on POST /api/v1/tasks/:id/reviews -> 403", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  // Phase 10 (commit 4): mintToken now validates zone slugs against the fixed ZONES vocabulary --
  // "staging" was never a real member, updated to "ops" (still disjoint from the task's default
  // 'local' zone, so the forbidden-zone case this test exercises is unchanged).
  const { rawToken } = mintPrincipal("wrong-zone", ["review:submit"], ["ops"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ verdict: "approved" }),
  });
  // Phase 13: 404 closes the cross-zone existence leak — "404 darf nicht zur Datenleckage zwischen Zonen führen".
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: `Task not found: ${id}` });
});

test("a client-supplied reviewedCommit in the body -> 400", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("submitter", ["review:submit"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ verdict: "approved", reviewedCommit: "deadbeef" }),
  });
  expect(res.status).toBe(400);
});

test("a client-supplied snake_case reviewed_diff_hash in the body -> 400", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("submitter2", ["review:submit"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ verdict: "approved", reviewed_diff_hash: "abc" }),
  });
  expect(res.status).toBe(400);
});

test("duplicate Idempotency-Key replays without appending a second row", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("idem-submitter", ["review:submit"]);
  const headers = { "content-type": "application/json", authorization: `Bearer ${rawToken}`, "Idempotency-Key": "review-key-1" };
  const body = JSON.stringify({ verdict: "approved" });

  const first = await fetch(`${url}/api/v1/tasks/${id}/reviews`, { method: "POST", headers, body });
  expect(first.status).toBe(200);
  const firstBody = await first.json();

  const retry = await fetch(`${url}/api/v1/tasks/${id}/reviews`, { method: "POST", headers, body });
  expect(retry.status).toBe(200);
  const retryBody = await retry.json();
  expect(retryBody.id).toBe(firstBody.id);

  const db = getDb();
  const rows = db.query("SELECT COUNT(*) AS c FROM reviews WHERE task_id=?").get(id) as { c: number };
  expect(rows.c).toBe(1);
});

test("no Idempotency-Key succeeds (optional mode)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("no-key-submitter", ["review:submit"]);
  const res = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${rawToken}` },
    body: JSON.stringify({ verdict: "approved" }),
  });
  expect(res.status).toBe(200);
});

test("GET /api/v1/tasks/:id/reviews lists rows with correct per-row CURRENT/STALE", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken: submitToken } = mintPrincipal("lister-submitter", ["review:submit"]);
  const submit = await fetch(`${url}/api/v1/tasks/${id}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${submitToken}` },
    body: JSON.stringify({ verdict: "approved" }),
  });
  expect(submit.status).toBe(200);

  // Land a new commit -> the review is now stale.
  fs.writeFileSync(path.join(repoDir, "b.txt"), "two\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "second"]);

  const { rawToken: readToken } = mintPrincipal("lister-reader", ["task:read"]);
  const list = await fetch(`${url}/api/v1/tasks/${id}/reviews`, { headers: { authorization: `Bearer ${readToken}` } });
  expect(list.status).toBe(200);
  const listBody = await list.json();
  expect(Array.isArray(listBody.reviews)).toBe(true);
  expect(listBody.reviews.length).toBe(1);
  expect(listBody.reviews[0].current).toBe(false);
});

test("GET /api/v1/tasks/:id/reviews on an unknown task -> 404", async () => {
  const cfg = makeServiceConfig();
  const { server, url } = createServer({ port: 0, config: cfg });
  stop = () => server.stop(true);

  const { rawToken } = mintPrincipal("unknown-reader", ["task:read"]);
  const res = await fetch(`${url}/api/v1/tasks/QA-9999/reviews`, { headers: { authorization: `Bearer ${rawToken}` } });
  expect(res.status).toBe(404);
});
