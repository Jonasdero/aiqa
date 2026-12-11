import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localHumanContext, type Scope } from "../../src/core/context";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import { sha256Hex } from "../../src/core/crypto";
import { API_V1_ROUTES } from "../../src/server/api-v1";
import { createServer } from "../../src/server/server";
import type { ServerConfig } from "../../src/server/service-mode";

let tmpHome: string;
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-links-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  stop?.();
  stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function base() {
  const at = nowIso();
  return {
    type: "bug" as const,
    project: "p",
    status: "backlog",
    risk: "medium",
    priority: 100,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: at,
    updated_at: at,
  };
}

function config(): ServerConfig {
  return {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: ["http://good.example"],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex("bootstrap-links-secret"),
    allowInsecureCookies: false,
  };
}

function token(name: string, scopes: Scope[], zones: string[] = ["local"]): string {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({
    principalId: principal.id,
    scopes,
    zones,
    expiresAt: new Date(Date.now() + 3600_000).toISOString(),
  }).rawToken;
}

function start() {
  const started = createServer({ port: 0, config: config() });
  stop = () => started.server.stop(true);
  return started.url;
}

function headers(rawToken: string): Record<string, string> {
  return { "content-type": "application/json", authorization: `Bearer ${rawToken}` };
}

async function callTaskLinkRoute(method: "POST" | "DELETE", taskId: string, body: unknown) {
  const route = API_V1_ROUTES.find((candidate) => candidate.name === `${method} /api/v1/tasks/:id/links`);
  if (!route) throw new Error(`Missing ${method} task-link route`);
  const req = new Request(`http://localhost/api/v1/tasks/${taskId}/links`, {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return route.handler([taskId], { req, url: new URL(req.url), requestContext: localHumanContext() });
}

for (const method of ["POST", "DELETE"] as const) {
  test(`${method} task links returns 400 for null and non-object JSON bodies`, async () => {
    const taskId = createTask(base(), "# T\n", { type: "bug" });
    for (const body of [null, "invalid", 42, []]) {
      expect(await callTaskLinkRoute(method, taskId, body)).toEqual({
        status: 400,
        json: { error: "system, relation, and externalId are required strings" },
      });
    }
  });
}

test("GET task links returns 404 for an unknown task", async () => {
  const url = start();
  const response = await fetch(`${url}/api/v1/tasks/QA-9999/links`, { headers: headers(token("reader", ["task:read"])) });
  expect(response.status).toBe(404);
});

test("POST task links returns 403 without task:update scope", async () => {
  const taskId = createTask(base(), "# T\n", { type: "bug" });
  const url = start();
  const response = await fetch(`${url}/api/v1/tasks/${taskId}/links`, {
    method: "POST",
    headers: headers(token("no-update", ["task:read"])),
    body: JSON.stringify({ system: "github", relation: "issue", externalId: "1" }),
  });
  expect(response.status).toBe(403);
});

test("POST task links returns 403 for a forbidden task zone", async () => {
  const taskId = createTask(base(), "# T\n", { type: "bug" });
  const url = start();
  const response = await fetch(`${url}/api/v1/tasks/${taskId}/links`, {
    method: "POST",
    headers: headers(token("wrong-zone", ["task:update"], ["ops"])),
    body: JSON.stringify({ system: "github", relation: "issue", externalId: "1" }),
  });
  // Phase 13: 404 closes the cross-zone existence leak — "404 darf nicht zur Datenleckage zwischen Zonen führen".
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: `Task not found: ${taskId}` });
});

test("POST task links returns 400 for an invalid slug", async () => {
  const taskId = createTask(base(), "# T\n", { type: "bug" });
  const url = start();
  const response = await fetch(`${url}/api/v1/tasks/${taskId}/links`, {
    method: "POST",
    headers: headers(token("writer", ["task:update"])),
    body: JSON.stringify({ system: "GitHub", relation: "issue", externalId: "1" }),
  });
  expect(response.status).toBe(400);
});

test("POST, GET, and DELETE task links round trip", async () => {
  const taskId = createTask(base(), "# T\n", { type: "bug" });
  const url = start();
  const rawToken = token("link-operator", ["task:update", "task:read"]);
  const body = JSON.stringify({
    system: "kanban",
    relation: "kanban-task",
    externalId: "kanban-9",
    url: "https://example.test/tasks/9",
    metadata: '{"lane":"ready"}',
  });

  const added = await fetch(`${url}/api/v1/tasks/${taskId}/links`, {
    method: "POST",
    headers: headers(rawToken),
    body,
  });
  expect(added.status).toBe(200);
  expect(await added.json()).toEqual(
    expect.objectContaining({ taskId, system: "kanban", relation: "kanban-task", externalId: "kanban-9" })
  );

  const listed = await fetch(`${url}/api/v1/tasks/${taskId}/links`, { headers: headers(rawToken) });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toEqual({
    links: [expect.objectContaining({ taskId, system: "kanban", relation: "kanban-task", externalId: "kanban-9" })],
  });

  const removed = await fetch(`${url}/api/v1/tasks/${taskId}/links`, {
    method: "DELETE",
    headers: headers(rawToken),
    body: JSON.stringify({ system: "kanban", relation: "kanban-task", externalId: "kanban-9" }),
  });
  expect(removed.status).toBe(200);
  expect(await removed.json()).toEqual(expect.objectContaining({ externalId: "kanban-9" }));
  expect((getDb().query("SELECT COUNT(*) AS count FROM task_links WHERE task_id=?").get(taskId) as { count: number }).count).toBe(0);
});
