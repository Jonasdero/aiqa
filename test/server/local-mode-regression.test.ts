// Pre-refactor regression pins for src/server/server.ts's CURRENT (untouched) local-mode behavior.
// This file is deliberately run again, unmodified, after the phase 5 service-mode refactor lands,
// to prove local mode still behaves exactly as it does today.
import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { createServer, API_ROUTES } from "../../src/server/server";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string; let stop: (() => void) | null = null;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-local-mode-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { stop?.(); stop = null; delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("GET / sets a Set-Cookie: aiqa_token=<token>... string", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain(`aiqa_token=${token}`);
});

test("the X-Aiqa-Token header auth path works end-to-end (GET /api/board with header succeeds)", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(200);
});

test("Origin-absent requests are accepted in local mode when Host matches", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const { hostname, port } = new URL(url);
  const res = await fetch(`${url}/api/board`, {
    headers: { host: `${hostname}:${port}`, "X-Aiqa-Token": token },
  });
  expect(res.status).toBe(200);
});

test("a non-allowed HTTP method on a route returns 405 with the correct Allow header", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks/${id}/done`, {
    method: "DELETE", headers: { "X-Aiqa-Token": token },
  });
  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("POST");
});

test("POST /api/tasks with a valid body returns 201", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks`, {
    method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ type: "feature", project: "p", title: "Created via API", description: "desc" }),
  });
  expect(res.status).toBe(201);
});

test("an unhandled exception inside a route handler surfaces as a 500 with the verbatim underlying error message in the JSON body's error field", async () => {
  // Same technique as serve.e2e.test.ts's "a newly added GET-only route..." test: temporarily
  // register a throwing route on the real dispatch table, hit it live, then restore the table.
  const originalLength = API_ROUTES.length;
  API_ROUTES.push({
    method: "GET",
    pattern: /^\/api\/boom$/,
    requiredScope: "task:read",
    handler: () => { throw new Error("boom-verbatim-message"); },
  });
  try {
    const { server, url, token } = createServer({ port: 0 });
    stop = () => server.stop(true);
    const res = await fetch(`${url}/api/boom`, { headers: { "X-Aiqa-Token": token } });
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error).toBe("boom-verbatim-message");
  } finally {
    API_ROUTES.length = originalLength;
  }
});

test("local-mode responses do NOT carry a Strict-Transport-Security header", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } });
  expect(res.headers.get("strict-transport-security")).toBeNull();
});

test("local-mode Set-Cookie does NOT set a Secure attribute", async () => {
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie.toLowerCase()).not.toContain("secure");
});
