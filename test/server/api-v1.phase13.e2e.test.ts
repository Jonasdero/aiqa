import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer } from "../../src/server/server";
import { sha256Hex } from "../../src/core/crypto";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { createTask, loadTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";
import { runGitInit } from "../../src/commands/git";
import type { ServerConfig } from "../../src/server/service-mode";

let tmpHome = "";
let stop: (() => void) | null = null;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-v1-phase13-e2e-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  stop?.();
  stop = null;
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function config(mode: "local" | "service" = "service"): ServerConfig {
  return {
    mode,
    bindAddress: "127.0.0.1",
    allowedOrigins: ["http://good.example"],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex("phase13-bootstrap"),
    allowInsecureCookies: false,
  };
}

function task(zone = "local"): string {
  const at = nowIso();
  return createTask({
    type: "bug", project: "phase13", status: "backlog", risk: "medium", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  }, "# Phase 13\n", { type: "bug" }, undefined, zone);
}

function start(mode: "local" | "service" = "service"): { url: string; token: string } {
  const started = createServer({ port: 0, config: config(mode) });
  stop = () => started.server.stop(true);
  return started;
}

function pat(name: string, scopes: Array<"task:read" | "task:update" | "admin:principals" | "admin:tokens">, zones = ["local"]): string {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({ principalId: principal.id, scopes, zones, expiresAt: new Date(Date.now() + 3600_000).toISOString() }).rawToken;
}

function patWithScopes(name: string, scopes: Array<"task:read" | "task:update" | "task:transition" | "lease:claim" | "evidence:write" | "verification:write" | "review:submit" | "admin:principals" | "admin:tokens">, zones = ["local"]): string {
  const principal = createPrincipal({ name, type: "agent" });
  return mintToken({ principalId: principal.id, scopes, zones, expiresAt: new Date(Date.now() + 3600_000).toISOString() }).rawToken;
}

test("admin routes reject loopback shared-token auth and accept real admin PATs", async () => {
  const local = start("local");
  const target = createPrincipal({ name: "shared-mint-target", type: "agent" });
  const shared = await fetch(`${local.url}/api/v1/principals`, { method: "POST", headers: { "X-Aiqa-Token": local.token, "content-type": "application/json" }, body: JSON.stringify({ name: "shared-nope", type: "agent" }) });
  expect(shared.status).toBe(403);
  expect(await shared.json()).toEqual({ error: "Local shared-token auth cannot access admin-scoped /api/v1 routes" });
  const sharedMint = await fetch(`${local.url}/api/v1/principals/${target.id}/tokens`, { method: "POST", headers: { "X-Aiqa-Token": local.token, "content-type": "application/json", "Idempotency-Key": "shared-mint" }, body: JSON.stringify({ scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() }) });
  expect(sharedMint.status).toBe(403);
  expect(await sharedMint.json()).toEqual({ error: "Local shared-token auth cannot access admin-scoped /api/v1 routes" });

  stop?.();
  stop = null;
  const started = start("service");
  const admin = pat("phase13-admin", ["admin:principals", "admin:tokens"]);
  const created = await fetch(`${started.url}/api/v1/principals`, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: JSON.stringify({ name: "real-principal", type: "agent" }) });
  expect(created.status).toBe(201);
  const principal = (await created.json()).principal;
  const minted = await fetch(`${started.url}/api/v1/principals/${principal.id}/tokens`, { method: "POST", headers: { authorization: `Bearer ${admin}`, "content-type": "application/json", "Idempotency-Key": "real-mint" }, body: JSON.stringify({ scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() }) });
  expect(minted.status).toBe(201);
  const mintedBody = await minted.json();
  expect(typeof mintedBody.token).toBe("string");
});

test("principal reads never expose raw or hashed token material", async () => {
  const started = start();
  const admin = pat("phase13-principal-admin", ["admin:principals", "admin:tokens"]);
  const principal = createPrincipal({ name: "listed", type: "agent" });
  const minted = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const response = await fetch(`${started.url}/api/v1/principals`, { headers: { authorization: `Bearer ${admin}` } });
  const body = JSON.stringify(await response.json());
  expect(body).not.toContain(minted.rawToken);
  expect(body).not.toContain(sha256Hex(minted.rawToken));
});

test("token mint idempotency returns the PAT once and caches metadata only", async () => {
  const started = start();
  const admin = patWithScopes("phase13-token-admin", ["admin:tokens"]);
  const principal = createPrincipal({ name: "mint-once-target", type: "agent" });
  const body = JSON.stringify({ scopes: ["task:read"], zones: ["local"], expiresAt: new Date(Date.now() + 3600_000).toISOString() });
  const headers = { authorization: `Bearer ${admin}`, "content-type": "application/json", "Idempotency-Key": "mint-once" };
  const first = await fetch(`${started.url}/api/v1/principals/${principal.id}/tokens`, { method: "POST", headers, body });
  const firstBody = await first.json() as Record<string, unknown>;
  const second = await fetch(`${started.url}/api/v1/principals/${principal.id}/tokens`, { method: "POST", headers, body });
  const secondBody = await second.json() as Record<string, unknown>;
  expect(first.status).toBe(201);
  expect(typeof firstBody.token).toBe("string");
  expect(firstBody.secretShownOnce).toBeUndefined();
  expect(second.status).toBe(201);
  expect(second.headers.get("Idempotency-Replayed")).toBe("true");
  expect(secondBody.token).toBeUndefined();
  expect(secondBody.secretShownOnce).toBe(true);
  const tokenRows = getDb().query("SELECT id FROM principal_tokens WHERE principal_id = ?").all(principal.id);
  expect(tokenRows).toHaveLength(1);
  const records = getDb().query("SELECT response_body FROM idempotency_records WHERE idempotency_key = ?").all("mint-once") as Array<{ response_body: string }>;
  expect(records).toHaveLength(1);
  expect(records[0].response_body).not.toContain(String(firstBody.token));
});

test("task cursor walk remains gap-free when a later row is inserted", async () => {
  const started = start();
  task(); task(); task();
  const reader = pat("phase13-reader", ["task:read"]);
  const visited: string[] = [];
  let cursor: string | null = null;
  for (;;) {
    const query: string = cursor ? `?limit=1&cursor=${cursor}` : "?limit=1";
    const response: Response = await fetch(`${started.url}/api/v1/tasks${query}`, { headers: { authorization: `Bearer ${reader}` } });
    expect(response.status).toBe(200);
    const body: { tasks: Array<{ data: { id: string } }>; nextCursor: string | null } = await response.json() as { tasks: Array<{ data: { id: string } }>; nextCursor: string | null };
    visited.push(...body.tasks.map((item: { data: { id: string } }) => item.data.id));
    if (!cursor) task();
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  expect(new Set(visited).size).toBe(visited.length);
  expect(visited.length).toBe(4);
});

test("tasks cursor walk returns all three rows with limit two", async () => {
  const started = start();
  const expected = [task(), task(), task()];
  const reader = patWithScopes("phase13-task-page-reader", ["task:read"]);
  const headers = { authorization: `Bearer ${reader}` };
  const first = await fetch(`${started.url}/api/v1/tasks?limit=2`, { headers });
  const firstBody = await first.json() as { tasks: Array<{ data: { id: string } }>; nextCursor: string | null };
  expect(first.status).toBe(200);
  expect(firstBody.tasks).toHaveLength(2);
  expect(firstBody.nextCursor).not.toBeNull();
  const second = await fetch(`${started.url}/api/v1/tasks?limit=2&cursor=${firstBody.nextCursor}`, { headers });
  const secondBody = await second.json() as { tasks: Array<{ data: { id: string } }>; nextCursor: string | null };
  expect(second.status).toBe(200);
  expect(secondBody.tasks).toHaveLength(1);
  expect(secondBody.nextCursor).toBeNull();
  expect([...firstBody.tasks, ...secondBody.tasks].map((row) => row.data.id)).toEqual(expected);
});

test("events cursor walk is gap-free and duplicate-free across pages", async () => {
  const started = start();
  task(); task(); task();
  const reader = patWithScopes("phase13-event-page-reader", ["task:read"]);
  const headers = { authorization: `Bearer ${reader}` };
  // This must remain the LAST setup step before the walk because principal/token creation emits events.
  // Event count per task is deliberately not hardcoded because task creation emits multiple events.
  const expected = (getDb().query("SELECT e.id FROM events e JOIN tasks t ON t.id=e.task_id WHERE t.zone='local' ORDER BY e.id").all() as Array<{ id: number }>).map((row) => row.id);
  const limit = 2;
  const visited: number[] = [];
  const pageSizes: number[] = [];
  let cursor: string | null = null;
  for (;;) {
    const query = cursor ? `?limit=${limit}&cursor=${cursor}` : `?limit=${limit}`;
    const response = await fetch(`${started.url}/api/v1/events${query}`, { headers });
    const body = await response.json() as { events: Array<{ id: number }>; nextCursor: string | null };
    expect(response.status).toBe(200);
    pageSizes.push(body.events.length);
    visited.push(...body.events.map((event) => event.id));
    if (body.nextCursor === null) break;
    expect(body.events).toHaveLength(limit);
    cursor = body.nextCursor;
  }
  expect(new Set(visited).size).toBe(visited.length);
  expect(visited).toEqual([...visited].sort((a, b) => a - b));
  expect(visited).toEqual(expected);
  expect(pageSizes.slice(0, -1).every((size) => size === limit)).toBe(true);
  expect(pageSizes.at(-1)).toBe(expected.length % limit || limit);
});

test("task detail hides a foreign-zone task exactly like an unknown task", async () => {
  const started = start();
  const foreign = task("ops");
  const reader = pat("phase13-zone-reader", ["task:read"]);
  const headers = { authorization: `Bearer ${reader}` };
  const hidden = await fetch(`${started.url}/api/v1/tasks/${foreign}`, { headers });
  const unknown = await fetch(`${started.url}/api/v1/tasks/QA-9999`, { headers });
  expect(hidden.status).toBe(404);
  expect(unknown.status).toBe(404);
  const hiddenBody = await hidden.json() as Record<string, unknown>;
  const unknownBody = await unknown.json() as Record<string, unknown>;
  expect(Object.keys(hiddenBody)).toEqual(["error"]);
  expect(Object.keys(unknownBody)).toEqual(["error"]);
  expect(hiddenBody.error).toBe(`Task not found: ${foreign}`);
  expect(unknownBody.error).toBe("Task not found: QA-9999");
  const messageTemplate = (body: Record<string, unknown>) =>
    typeof body.error === "string" ? body.error.replace(/^Task not found: .+$/, "Task not found: <requested-id>") : body.error;
  expect(messageTemplate(hiddenBody)).toBe(messageTemplate(unknownBody));
});

test("every task-scoped route hides foreign-zone tasks like unknown tasks", async () => {
  const started = start();
  const foreign = task("ops");
  const unknown = "QA-9999";
  const before = loadTask(foreign);
  const routes: Array<{
    method: "GET" | "POST" | "PATCH" | "DELETE";
    suffix: string;
    scope: "task:read" | "task:update" | "task:transition" | "lease:claim" | "evidence:write" | "verification:write" | "review:submit";
    body?: string;
  }> = [
    { method: "GET", suffix: "", scope: "task:read" },
    { method: "PATCH", suffix: "", scope: "task:update", body: "{}" },
    { method: "POST", suffix: "/move", scope: "task:transition", body: JSON.stringify({ status: "in_progress" }) },
    { method: "POST", suffix: "/transition", scope: "task:transition", body: JSON.stringify({ status: "in_progress" }) },
    { method: "POST", suffix: "/comments", scope: "task:update", body: JSON.stringify({ text: "foreign" }) },
    { method: "POST", suffix: "/evidence", scope: "evidence:write", body: "not-a-png" },
    { method: "POST", suffix: "/verifications", scope: "verification:write", body: JSON.stringify({ command: "true", exitCode: 0 }) },
    { method: "POST", suffix: "/reviews", scope: "review:submit", body: JSON.stringify({ verdict: "approved" }) },
    { method: "GET", suffix: "/reviews", scope: "task:read" },
    { method: "POST", suffix: "/links", scope: "task:update", body: JSON.stringify({ system: "github", relation: "issue", externalId: "foreign" }) },
    { method: "GET", suffix: "/links", scope: "task:read" },
    { method: "DELETE", suffix: "/links", scope: "task:update", body: JSON.stringify({ system: "github", relation: "issue", externalId: "foreign" }) },
    { method: "POST", suffix: "/complete", scope: "task:transition" },
    { method: "POST", suffix: "/claim", scope: "lease:claim", body: "{}" },
  ];

  for (const [index, route] of routes.entries()) {
    const token = patWithScopes(`phase13-zone-route-${index}`, [route.scope]);
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (route.body !== undefined) headers["content-type"] = route.suffix === "/evidence" ? "image/png" : "application/json";
    const request = (taskId: string) => fetch(`${started.url}/api/v1/tasks/${taskId}${route.suffix}`, {
      method: route.method,
      headers: { ...headers, ...(route.suffix === "/claim" ? { "Idempotency-Key": `zone-route-${index}-${taskId}` } : {}) },
      ...(route.body !== undefined ? { body: route.body } : {}),
    });
    const [hidden, missing] = await Promise.all([request(foreign), request(unknown)]);
    expect(hidden.status).toBe(404);
    expect(missing.status).toBe(404);
    const hiddenBody = await hidden.json() as Record<string, unknown>;
    const missingBody = await missing.json() as Record<string, unknown>;
    expect(Object.keys(hiddenBody)).toEqual(["error"]);
    expect(Object.keys(missingBody)).toEqual(["error"]);
    expect(hiddenBody.error).toBe(`Task not found: ${foreign}`);
    expect(missingBody.error).toBe(`Task not found: ${unknown}`);
  }

  const after = loadTask(foreign);
  expect(after.data.status).toBe(before.data.status);
  expect(after.body).toBe(before.body);
});

test("PATCH status changes are rejected so task:update cannot bypass transition gates", async () => {
  const started = start();
  const id = task();
  const before = loadTask(id);
  const writer = pat("phase13-patch-status-writer", ["task:update"]);
  const response = await fetch(`${started.url}/api/v1/tasks/${id}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
    body: JSON.stringify({ status: "done" }),
  });
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ error: "status changes are not allowed via PATCH; use /transition or /complete" });
  const after = loadTask(id);
  expect(after.data.status).toBe(before.data.status);
  expect(after.data.version).toBe(before.data.version);
});

test("force on the transition route still requires admin:policies", async () => {
  const started = start();
  const id = task();
  const before = loadTask(id);
  const writer = patWithScopes("phase13-force-writer", ["task:transition"]);
  const response = await fetch(`${started.url}/api/v1/tasks/${id}/transition`, {
    method: "POST",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
    body: JSON.stringify({ status: "in_progress", force: true }),
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toEqual({ error: "missing scope admin:policies", code: "missing_scope" });
  expect(loadTask(id).data.status).toBe(before.data.status);
});

test("repeated comment with one idempotency key replays without a second mutation", async () => {
  const started = start();
  const id = task();
  const writer = pat("phase13-writer", ["task:update"]);
  const headers = { authorization: `Bearer ${writer}`, "content-type": "application/json", "Idempotency-Key": "comment-once" };
  const body = JSON.stringify({ text: "once" });
  const first = await fetch(`${started.url}/api/v1/tasks/${id}/comments`, { method: "POST", headers, body });
  const second = await fetch(`${started.url}/api/v1/tasks/${id}/comments`, { method: "POST", headers, body });
  expect(first.status).toBe(200);
  expect(second.status).toBe(200);
  expect(second.headers.get("Idempotency-Replayed")).toBe("true");
  expect((loadTask(id).body.match(/once/g) ?? []).length).toBe(1);
});

test("PATCH cannot lower regression_required after it is ratcheted true", async () => {
  const started = start();
  const id = task();
  getDb().query("UPDATE tasks SET regression_required='true' WHERE id=?").run(id);
  const writer = pat("phase13-ratchet-writer", ["task:update"]);

  const response = await fetch(`${started.url}/api/v1/tasks/${id}`, {
    method: "PATCH",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
    body: JSON.stringify({ regression_required: false }),
  });

  expect(response.status).toBe(200);
  expect(loadTask(id).data.regression_required).toBe("true");
});

async function patch(url: string, token: string, id: string, body: unknown): Promise<Response> {
  return fetch(`${url}/api/v1/tasks/${id}`, { method: "PATCH", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
}

test("PATCH rejects multi-line, non-string, and invalid field values with 400 and leaves the task untouched", async () => {
  const started = start();
  const id = task();
  const before = loadTask(id);
  const writer = pat("phase13-patch-validation-writer", ["task:update"]);
  for (const body of [
    { repo: "x\nstatus: archived" },
    { branch: "a\r\nb" },
    { pr: { a: 1 } },
    { commit: 5 },
    { regression_required: "banana" },
    { risk: "nope" },
  ]) {
    const response = await patch(started.url, writer, id, body);
    expect(response.status).toBe(400);
  }
  const after = loadTask(id);
  expect(after.data).toEqual(before.data);
  expect(after.body).toBe(before.body);
});

test("PATCH clears repo, branch, commit, pr, linear_id and github_issue with null or an empty string", async () => {
  const started = start();
  const id = task();
  const writer = pat("phase13-patch-clear-writer", ["task:update"]);
  const fields = ["repo", "branch", "commit", "pr", "linear_id", "github_issue"] as const;
  for (const clearWith of [null, ""]) {
    const set = await patch(started.url, writer, id, Object.fromEntries(fields.map((f) => [f, "x"])));
    expect(set.status).toBe(200);
    expect(loadTask(id).data.repo).toBe("x");
    const cleared = await patch(started.url, writer, id, Object.fromEntries(fields.map((f) => [f, clearWith])));
    expect(cleared.status).toBe(200);
    for (const f of fields) expect(loadTask(id).data[f]).toBe("");
  }
});

test("PATCH rejects project so a task cannot move between projects without aiqa mv", async () => {
  const started = start();
  const id = task();
  const writer = pat("phase13-patch-project-writer", ["task:update"]);
  const response = await patch(started.url, writer, id, { project: "other", repo: "r" });
  expect(response.status).toBe(400);
  expect(((await response.json()) as { error: string }).error).toContain("aiqa mv");
  expect(loadTask(id).data.project).toBe("phase13");
  expect(loadTask(id).data.repo).toBe("");
});

test("PATCH works on a task whose stored risk is a legacy value when risk is not in the body", async () => {
  const started = start();
  const id = task();
  getDb().query("UPDATE tasks SET risk='med' WHERE id=?").run(id);
  const writer = pat("phase13-patch-legacy-writer", ["task:update"]);
  expect((await patch(started.url, writer, id, { priority: 7 })).status).toBe(200);
  expect(loadTask(id).data.priority).toBe(7);
});

test("comment returns 200 with a warning when the git audit commit fails after the write", async () => {
  runGitInit();
  const started = start();
  const id = task();
  fs.rmSync(path.join(tmpHome, ".git", "index"), { force: true });
  fs.rmSync(path.join(tmpHome, ".git", "HEAD"), { force: true });
  const writer = pat("phase13-warn-writer", ["task:update"]);
  const response = await fetch(`${started.url}/api/v1/tasks/${id}/comments`, {
    method: "POST",
    headers: { authorization: `Bearer ${writer}`, "content-type": "application/json", "Idempotency-Key": "warn-once" },
    body: JSON.stringify({ text: "durable note" }),
  });
  expect(response.status).toBe(200);
  const json = (await response.json()) as { warning?: string; audit?: string };
  expect(json.warning).toBe("saved, but the git audit commit failed");
  expect(json.audit).toBe("failed");
  expect((loadTask(id).body.match(/durable note/g) ?? []).length).toBe(1);
});
