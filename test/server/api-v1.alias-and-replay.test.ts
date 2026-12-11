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
import { createTask, loadTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import type { Scope } from "../../src/core/context";

let tmpHome: string;
let repoDir: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-alias-"));
  process.env.AIQA_HOME = tmpHome;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-alias-repo-"));
  execFileSync("git", ["-C", repoDir, "init", "-q"]);
  execFileSync("git", ["-C", repoDir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", repoDir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(repoDir, "a.txt"), "one\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "init"]);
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
  return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: repoDir, branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at };
}

function makeServiceConfig(): ServerConfig {
  return {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: ["http://good.example"],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex("bootstrap-alias-secret"),
    allowInsecureCookies: false,
  };
}

function mintFor(principalId: string, scopes: Scope[], zones: string[] = ["local"]) {
  return mintToken({ principalId, scopes, zones, expiresAt: new Date(Date.now() + 3600_000).toISOString() });
}

function mintPrincipal(name: string, scopes: Scope[], zones: string[] = ["local"]) {
  return mintFor(createPrincipal({ name, type: "agent" }).id, scopes, zones);
}

function startServer(): string {
  const { server, url } = createServer({ port: 0, config: makeServiceConfig() });
  stop = () => server.stop(true);
  return url;
}

function aliasedTask(alias: string): string {
  const id = createTask(base(), "# T\n", { type: "bug" });
  getDb().query("UPDATE tasks SET legacy_id=? WHERE id=?").run(alias, id);
  return id;
}

function post(url: string, token: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}`, ...headers },
    body: JSON.stringify(body),
  });
}

// --- F3 ------------------------------------------------------------------------------------------

test("POST /api/v1/tasks/:alias/move cannot bypass another principal's lease on the canonical task", async () => {
  const id = aliasedTask("QA-0777");
  const base_ = startServer();
  const owner = mintPrincipal("owner", ["lease:claim"]);
  expect((await post(`${base_}/api/v1/tasks/${id}/claim`, owner.rawToken, {}, { "Idempotency-Key": "claim-1" })).status).toBe(200);

  const other = mintPrincipal("other", ["task:transition"]);
  const res = await post(`${base_}/api/v1/tasks/QA-0777/move`, other.rawToken, { status: "in_progress" });
  expect(res.status).not.toBe(200);
  expect(loadTask(id).data.status).not.toBe("in_progress");
});

// --- F4 ------------------------------------------------------------------------------------------

test("POST /api/v1/tasks/:alias/claim claims the canonical task", async () => {
  const id = aliasedTask("QA-0777");
  const url = startServer();
  const { rawToken } = mintPrincipal("claimer", ["lease:claim"]);
  const res = await post(`${url}/api/v1/tasks/QA-0777/claim`, rawToken, {}, { "Idempotency-Key": "claim-alias" });
  expect(res.status).toBe(200);
  expect((await res.json()).taskId).toBe(id);
});

test("GET /api/v1/tasks/:alias/reviews lists the canonical task's reviews, not an empty list", async () => {
  const id = aliasedTask("QA-0777");
  const url = startServer();
  const { rawToken: submitToken } = mintPrincipal("submitter", ["review:submit"]);
  expect((await post(`${url}/api/v1/tasks/${id}/reviews`, submitToken, { verdict: "approved" })).status).toBe(200);

  const { rawToken: readToken } = mintPrincipal("reader", ["task:read"]);
  const list = await fetch(`${url}/api/v1/tasks/QA-0777/reviews`, { headers: { authorization: `Bearer ${readToken}` } });
  expect(list.status).toBe(200);
  expect((await list.json()).reviews.length).toBe(1);
});

test("POST /api/v1/tasks/:alias/reviews and /verifications record against the canonical task", async () => {
  const id = aliasedTask("QA-0777");
  const url = startServer();
  const { rawToken: reviewToken } = mintPrincipal("submitter", ["review:submit"]);
  expect((await post(`${url}/api/v1/tasks/QA-0777/reviews`, reviewToken, { verdict: "approved" })).status).toBe(200);
  const { rawToken: verifyToken } = mintPrincipal("verifier", ["verification:write"]);
  expect((await post(`${url}/api/v1/tasks/QA-0777/verifications`, verifyToken, { command: "bun test", exitCode: 0 })).status).toBe(201);
  const db = getDb();
  expect((db.query("SELECT COUNT(*) AS n FROM reviews WHERE task_id=?").get(id) as { n: number }).n).toBe(1);
  expect((db.query("SELECT COUNT(*) AS n FROM verification_runs WHERE task_id=?").get(id) as { n: number }).n).toBe(1);
});

// --- F1 ------------------------------------------------------------------------------------------

test("an Idempotency-Key replay of POST /api/v1/tasks re-checks the current token's zone entitlement", async () => {
  const url = startServer();
  const principal = createPrincipal({ name: "shared-principal", type: "agent" });
  const financeToken = mintFor(principal.id, ["task:create"], ["finance"]).rawToken;
  const localToken = mintFor(principal.id, ["task:create"], ["local"]).rawToken;
  const body = { type: "bug", project: "p", title: "t", description: "d", zone: "finance" };
  const headers = { "Idempotency-Key": "create-finance" };

  const first = await post(`${url}/api/v1/tasks`, financeToken, body, headers);
  expect(first.status).toBe(201);

  const replay = await post(`${url}/api/v1/tasks`, localToken, body, headers);
  expect(replay.status).toBe(403);
  expect(JSON.stringify(await replay.json())).not.toContain((await first.json()).id ?? "QA-");
});

test("an Idempotency-Key replay of POST /api/v1/tasks with an explicit null zone re-checks the default zone", async () => {
  const url = startServer();
  const principal = createPrincipal({ name: "null-zone-principal", type: "agent" });
  const localToken = mintFor(principal.id, ["task:create"], ["local"]).rawToken;
  const financeToken = mintFor(principal.id, ["task:create"], ["finance"]).rawToken;
  const body = { type: "bug", project: "p", title: "t", description: "d", zone: null };
  const headers = { "Idempotency-Key": "create-null-zone" };

  expect((await post(`${url}/api/v1/tasks`, localToken, body, headers)).status).toBe(201); // null means "local"
  const replay = await post(`${url}/api/v1/tasks`, financeToken, body, headers);
  expect(replay.status).toBe(403);
});
