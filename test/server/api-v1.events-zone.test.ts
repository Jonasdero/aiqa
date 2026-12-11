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
import { createTask, deleteTask, setTaskZone } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import type { Scope } from "../../src/core/context";

let tmpHome: string;
let repoDir: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-events-zone-"));
  process.env.AIQA_HOME = tmpHome;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-events-zone-repo-"));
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


async function eventCommands(url: string, token: string): Promise<Array<{ command: string; taskId: string | null }>> {
  const res = await fetch(`${url}/api/v1/events`, { headers: { authorization: `Bearer ${token}` } });
  expect(res.status).toBe(200);
  return ((await res.json()) as { events: Array<{ command: string; taskId: string | null }> }).events;
}

// --- F13 -----------------------------------------------------------------------------------------

test("events of a deleted task stay visible to the zone that owned it, hidden from other zones", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  deleteTask(id);
  const url = startServer();
  const local = mintPrincipal("zone-local-reader", ["task:read"], ["local"]).rawToken;
  const finance = mintPrincipal("zone-finance-reader", ["task:read"], ["finance"]).rawToken;

  const seenByLocal = (await eventCommands(url, local)).filter((e) => e.taskId === id).map((e) => e.command);
  expect(seenByLocal).toEqual(["new", "task_deleted"]);
  expect((await eventCommands(url, finance)).filter((e) => e.taskId === id)).toEqual([]);
});

test("a live task's history follows its current zone", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  setTaskZone(getDb(), id, "finance");
  const url = startServer();
  const local = mintPrincipal("zone-local-reader2", ["task:read"], ["local"]).rawToken;
  const finance = mintPrincipal("zone-finance-reader2", ["task:read"], ["finance"]).rawToken;

  expect((await eventCommands(url, local)).filter((e) => e.taskId === id)).toEqual([]);
  expect((await eventCommands(url, finance)).filter((e) => e.taskId === id).length).toBeGreaterThan(0);
});

// --- order=desc ----------------------------------------------------------------------------------

test("order=desc pages newest first, and the cursor continues toward older events", async () => {
  const ids = [1, 2, 3].map(() => createTask(base(), "# T\n", { type: "bug" }));
  const url = startServer();
  const headers = { authorization: `Bearer ${mintPrincipal("desc-reader", ["task:read"]).rawToken}` };
  type Page = { events: Array<{ id: number; taskId: string | null }>; nextCursor: string | null };

  const first = (await (await fetch(`${url}/api/v1/events?order=desc&limit=2`, { headers })).json()) as Page;
  expect(first.events.map((e) => e.taskId)).toEqual([ids[2], ids[1]]);
  expect(first.nextCursor).toBe(String(first.events[1].id));

  const second = (await (await fetch(`${url}/api/v1/events?order=desc&limit=2&cursor=${first.nextCursor}`, { headers })).json()) as Page;
  expect(second.events.map((e) => e.taskId)).toEqual([ids[0]]);
  expect(second.nextCursor).toBeNull();

  expect((await fetch(`${url}/api/v1/events?order=sideways`, { headers })).status).toBe(400);
});
