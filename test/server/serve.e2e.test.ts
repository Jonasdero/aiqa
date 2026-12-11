import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import net from "node:net";
import { createServer, matchApiRoute, API_ROUTES, type RouteDef } from "../../src/server/server";
import { buildUiBundle } from "../../src/server/build";
import { createTask, createPapercut, setParent } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string; let stop: (() => void) | null = null;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-serve-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { stop?.(); stop = null; delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("the UI bundle compiles with Bun.build", async () => {
  const js = await buildUiBundle();
  expect(js.length).toBeGreaterThan(0);
});

test("server serves the shell and answers the board API", async () => {
  const id = createTask(base(), "# Served\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 }); // port 0 = ephemeral
  stop = () => server.stop(true);
  const html = await fetch(`${url}/`).then((r) => r.text());
  expect(html).toContain("<div id=\"app\"");
  const board = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(board.columns.find((c: { status: string }) => c.status === "backlog").tasks[0].id).toBe(id);
});

test("the board, search, and stats APIs honor the ?project= query param end to end", async () => {
  createTask(base(), "# In p\n", { type: "bug" });
  createTask({ ...base(), project: "other" }, "# In other\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const board = await fetch(`${url}/api/board?project=other`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(board.columns.flatMap((c: { tasks: { project: string }[] }) => c.tasks)).toHaveLength(1);
  expect(board.projects.sort()).toEqual(["other", "p"]);

  const search = await fetch(`${url}/api/search?q=In&project=other`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(search.results).toHaveLength(1);

  const stats = await fetch(`${url}/api/stats?project=other`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(stats.total).toBe(1);
});

test("POST /api/tasks creates a task and it shows up on the board", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks`, {
    method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ type: "feature", project: "p", title: "Created via API", description: "desc" }),
  });
  expect(res.status).toBe(201);
  const created = await res.json();
  expect(created.id).toMatch(/^QA-\d{4}$/);

  const board = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  const task = board.columns.flatMap((c: { tasks: { id: string; title: string }[] }) => c.tasks).find((t: { id: string }) => t.id === created.id);
  expect(task.title).toBe("Created via API");
});

test("DELETE /api/tasks/:id removes the task (200) and it disappears from the board", async () => {
  const id = createTask(base(), "# Doomed\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const res = await fetch(`${url}/api/tasks/${id}`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.deleted).toEqual([id]);

  const gone = await fetch(`${url}/api/tasks/${id}`, { headers: { "X-Aiqa-Token": token } });
  expect(gone.status).toBe(404);

  const board = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(board.columns.flatMap((c: { tasks: { id: string }[] }) => c.tasks).find((t: { id: string }) => t.id === id)).toBeUndefined();
});

test("DELETE /api/tasks/:id returns 404 for a missing task and 400 for a malformed id", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const missing = await fetch(`${url}/api/tasks/QA-9999`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(missing.status).toBe(404);

  const malformed = await fetch(`${url}/api/tasks/not-an-id`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(malformed.status).toBe(400);
});

test("DELETE /api/tasks/:id?cascade=1 deletes a parent and its child end to end", async () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  setParent(child, parent);
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const refused = await fetch(`${url}/api/tasks/${parent}`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(refused.status).toBe(400);

  const ok = await fetch(`${url}/api/tasks/${parent}?cascade=1`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(ok.status).toBe(200);
  const body = await ok.json();
  expect(body.deleted.sort()).toEqual([parent, child].sort());
});

test("DELETE /api/projects/:name deletes the project's tasks (200 + count) and it leaves the board", async () => {
  createTask({ ...base(), project: "gone" }, "# A\n", { type: "bug" });
  createTask({ ...base(), project: "gone" }, "# B\n", { type: "bug" });
  createTask({ ...base(), project: "keep" }, "# Keep\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const res = await fetch(`${url}/api/projects/gone`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.deletedTasks).toBe(2);

  const board = await fetch(`${url}/api/board`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(board.projects).toEqual(["keep"]);
  expect(board.columns.flatMap((c: { tasks: { project: string }[] }) => c.tasks).every((t: { project: string }) => t.project === "keep")).toBe(true);
});

test("DELETE /api/projects/:name returns 404 for an unknown project", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/projects/nope`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(404);
});

test("DELETE /api/projects/:name without a token is rejected with 401", async () => {
  createTask({ ...base(), project: "gone" }, "# A\n", { type: "bug" });
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/projects/gone`, { method: "DELETE" });
  expect(res.status).toBe(401);
});

test("DELETE /api/tasks/:id without a token is rejected with 401", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks/${id}`, { method: "DELETE" });
  expect(res.status).toBe(401);
});

test("a cross-origin POST is rejected with 403", async () => {
  createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks/QA-0001/move`, {
    method: "POST", headers: { "content-type": "application/json", origin: "http://evil.example", "X-Aiqa-Token": token },
    body: JSON.stringify({ status: "ready_for_ai" }) });
  expect(res.status).toBe(403);
});

test("a non-POST mutation verb (DELETE) is rejected with 405", async () => {
  createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks/QA-0001/done`, {
    method: "DELETE", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
  });
  expect(res.status).toBe(405);
  const body = await res.json();
  expect(body.error).toBe("Method not allowed");
  expect(res.headers.get("allow")).toBe("POST");
});

test("a GET-only route rejects a non-GET verb with 405 and Allow: GET", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/board`, {
    method: "DELETE", headers: { "X-Aiqa-Token": token },
  });
  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("GET");
});

test("a GET with a spoofed Host header (DNS rebinding) is rejected with 403", async () => {
  createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const actualPort = new URL(url).port;
  const wrongPort = String(Number(actualPort) + 1);
  const res = await fetch(`${url}/api/board`, {
    method: "GET",
    headers: { host: `attacker.example:${wrongPort}`, "X-Aiqa-Token": token },
  });
  expect(res.status).toBe(403);
});

test("a request missing the auth token is rejected with 401", async () => {
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/board`);
  expect(res.status).toBe(401);
  const body = await res.json();
  expect(body.error).toBe("Missing or invalid auth token");
});

test("a request presenting the real token ONLY via the ?token= query param is rejected with 401 (query-param auth was removed)", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/board?token=${token}`);
  expect(res.status).toBe(401);
});

test("GET / sets the aiqa_token cookie", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/`);
  const setCookie = res.headers.get("set-cookie") ?? "";
  expect(setCookie).toContain(`aiqa_token=${token}`);
});

test("a request authorized via ONLY the aiqa_token cookie (no X-Aiqa-Token header) succeeds -- this is the path the real web UI's same-origin fetch() calls actually use", async () => {
  createTask(base(), "# T\n", { type: "bug" });
  const { server, url } = createServer({ port: 0 });
  stop = () => server.stop(true);

  // First hit GET / the way a browser would, to receive the Set-Cookie the server issues.
  const shellRes = await fetch(`${url}/`);
  const setCookie = shellRes.headers.get("set-cookie") ?? "";
  const cookiePair = setCookie.split(";")[0]; // "aiqa_token=<token>"
  expect(cookiePair).toMatch(/^aiqa_token=/);

  // Now make an unrelated request carrying only that cookie -- no header, no query token.
  const res = await fetch(`${url}/api/board`, { headers: { cookie: cookiePair } });
  expect(res.status).toBe(200);
  const board = await res.json();
  expect(board.columns.find((c: { status: string }) => c.status === "backlog").tasks).toHaveLength(1);
});

test("POST evidence upload above the size cap is rejected with 413 before the body is read", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const { hostname, port } = new URL(url);

  // fetch() recomputes Content-Length from the actual body it's given, so a raw socket is used
  // here to declare an oversized Content-Length while sending far fewer bytes -- this proves the
  // handler rejects on the header alone, before it ever tries to buffer the (never-sent) body.
  const oversizedLength = 25 * 1024 * 1024 + 1;
  const response: string = await new Promise((resolve, reject) => {
    const socket = net.connect(Number(port), hostname, () => {
      const requestHead = [
        `POST /api/tasks/${id}/evidence HTTP/1.1`,
        `Host: ${hostname}:${port}`,
        `X-Aiqa-Token: ${token}`,
        `Content-Type: image/png`,
        `Content-Length: ${oversizedLength}`,
        `Connection: close`,
        "",
        "",
      ].join("\r\n");
      socket.write(requestHead);
      // Deliberately not writing oversizedLength bytes of body.
    });
    let data = "";
    socket.on("data", (chunk) => { data += chunk.toString("utf-8"); });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.setTimeout(5000, () => { socket.destroy(); resolve(data); });
  });

  expect(response).toContain(" 413 ");
  expect(response).toContain("Evidence upload too large");
});

test("POST /api/tasks with malformed JSON body returns 400", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: "{not valid json",
  });
  expect(res.status).toBe(400);
  const body = await res.json();
  expect(body.error).toBe("Invalid JSON body");
});

test("GET /api/papercuts lists papercuts, and POST resolve/promote mirror the CLI end to end", async () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "dead-end tool call", project: "p" });
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);

  const list = await fetch(`${url}/api/papercuts`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(list.papercuts.map((p: { id: string }) => p.id)).toContain(id);

  const promoted = await fetch(`${url}/api/papercuts/${id}/promote`, {
    method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ type: "bug", title: "Fix the dead-end tool call" }),
  });
  expect(promoted.status).toBe(200);
  const promotedBody = await promoted.json();
  expect(promotedBody.id).toMatch(/^QA-\d{4}$/);

  const listAfter = await fetch(`${url}/api/papercuts?status=promoted`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(listAfter.papercuts.map((p: { id: string }) => p.id)).toContain(id);

  const id2 = createPapercut({ source: "human", category: "workflow", message: "another friction point", project: "p" });
  const resolved = await fetch(`${url}/api/papercuts/${id2}/resolve`, {
    method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ reason: "fixed" }),
  });
  expect(resolved.status).toBe(200);

  const id3 = createPapercut({ source: "human", category: "setup", message: "noise", project: "p" });
  const ignored = await fetch(`${url}/api/papercuts/${id3}/ignore`, {
    method: "POST", headers: { "content-type": "application/json", "X-Aiqa-Token": token },
    body: JSON.stringify({ reason: "not worth it" }),
  });
  expect(ignored.status).toBe(200);
  const listIgnored = await fetch(`${url}/api/papercuts?status=ignored&category=setup`, { headers: { "X-Aiqa-Token": token } }).then((r) => r.json());
  expect(listIgnored.papercuts.map((p: { id: string }) => p.id)).toEqual([id3]);
});

test("a GET-only papercuts route rejects a non-GET verb with 405 and Allow: GET", async () => {
  const { server, url, token } = createServer({ port: 0 });
  stop = () => server.stop(true);
  const res = await fetch(`${url}/api/papercuts`, { method: "DELETE", headers: { "X-Aiqa-Token": token } });
  expect(res.status).toBe(405);
  expect(res.headers.get("allow")).toBe("GET");
});

test("matchApiRoute derives dispatch and Allow header from a single route table entry (no second list to update)", () => {
  // A brand-new GET-only route, added to an ad hoc table exactly the way a real one would be
  // added to API_ROUTES -- one entry, nothing else to keep in sync.
  const routes: RouteDef[] = [...API_ROUTES, { method: "GET", pattern: /^\/api\/widgets$/, requiredScope: "task:read", handler: () => new Response("ok") }];

  const getMatch = matchApiRoute("/api/widgets", "GET", routes);
  expect(getMatch.route).toBeDefined();
  expect(getMatch.allowedMethods).toEqual(new Set(["GET"]));

  const postMatch = matchApiRoute("/api/widgets", "POST", routes);
  expect(postMatch.route).toBeUndefined();
  expect([...postMatch.allowedMethods]).toEqual(["GET"]);

  const unknownMatch = matchApiRoute("/api/does-not-exist", "GET", routes);
  expect(unknownMatch.route).toBeUndefined();
  expect(unknownMatch.allowedMethods.size).toBe(0);
});

test("a newly added GET-only route rejects a non-GET verb with 405 and the correct Allow header end to end", async () => {
  // Prove the *live* dispatch (createServer -> matchApiRoute -> API_ROUTES) exhibits the same
  // behavior, not just the standalone matcher: temporarily register a new GET-only route on the
  // real table, hit it over HTTP with the wrong verb, then restore the table.
  const originalLength = API_ROUTES.length;
  API_ROUTES.push({ method: "GET", pattern: /^\/api\/widgets$/, requiredScope: "task:read", handler: () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }) });
  try {
    const { server, url, token } = createServer({ port: 0 });
    stop = () => server.stop(true);
    const getRes = await fetch(`${url}/api/widgets`, { headers: { "X-Aiqa-Token": token } });
    expect(getRes.status).toBe(200);

    const postRes = await fetch(`${url}/api/widgets`, { method: "POST", headers: { "X-Aiqa-Token": token } });
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET");
  } finally {
    API_ROUTES.length = originalLength;
  }
});
