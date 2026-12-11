import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import {
  ALLOWED_TOOL_NAMES,
  FORBIDDEN_TOOL_NAMES,
  MCP_TOOLS,
  createMcpServer,
  createMcpBackend,
  invokeLocal,
  type McpBackend,
} from "../src/mcp";
import { createRemoteClient } from "../src/core/remote";
import { runInit } from "../src/commands/init";

const allowed = [
  "aiqa_task_create", "aiqa_task_get", "aiqa_task_search", "aiqa_task_claim_next",
  "aiqa_task_similar",
  "aiqa_lease_heartbeat", "aiqa_lease_release", "aiqa_task_comment", "aiqa_evidence_attach",
  "aiqa_verification_record", "aiqa_review_submit", "aiqa_task_transition", "aiqa_task_complete",
  "aiqa_task_links_get", "aiqa_task_link_add",
] as const;

const forbidden = [
  "aiqa_execute_shell", "aiqa_execute_sql", "aiqa_call_url", "aiqa_read_arbitrary_file",
  "aiqa_write_arbitrary_file", "aiqa_run_n8n_workflow",
] as const;

function rpc(method: string, params?: unknown, id: number | string = 1) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
}

function fakeBackend(calls: Array<{ name: string; args: unknown; key: string }>): McpBackend {
  return {
    async invoke(name, args, idempotencyKey) {
      calls.push({ name, args, key: idempotencyKey });
      return { ok: true };
    },
  };
}

test("exposes exactly the allowed tools and no forbidden escape hatch", () => {
  expect(ALLOWED_TOOL_NAMES).toEqual(allowed);
  expect(MCP_TOOLS.map((tool) => tool.name)).toEqual([...allowed]);
  for (const name of forbidden) {
    expect(ALLOWED_TOOL_NAMES).not.toContain(name);
    expect(MCP_TOOLS.map((tool) => tool.name)).not.toContain(name);
  }
  expect([...FORBIDDEN_TOOL_NAMES]).toEqual([...forbidden]);
});

test("malformed tool arguments return a clear JSON-RPC error", async () => {
  const server = createMcpServer({ backend: fakeBackend([]) });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: {} }));
  expect(response).toMatchObject({ error: { code: -32602 } });
  expect(response.error.message).toContain("taskId");
});

test("valid arguments route to the injected backend", async () => {
  const calls: Array<{ name: string; args: unknown; key: string }> = [];
  const server = createMcpServer({ backend: fakeBackend(calls) });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_comment", arguments: { taskId: "QA-0001", text: "hello" } }));
  expect(response).toMatchObject({ result: { content: [{ type: "text" }] } });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ name: "aiqa_task_comment", args: { taskId: "QA-0001", text: "hello" } });
});

test("duplicate JSON-RPC invocations reuse keys, distinct invocations get fresh keys", async () => {
  const calls: Array<{ name: string; args: unknown; key: string }> = [];
  const server = createMcpServer({ backend: fakeBackend(calls) });
  const request = rpc("tools/call", { name: "aiqa_task_complete", arguments: { taskId: "QA-0001" } });
  await server.handle(request);
  await server.handle(request);
  await server.handle(rpc("tools/call", { name: "aiqa_task_complete", arguments: { taskId: "QA-0001" } }, 2));
  expect(calls[0].key).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls[1].key).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls[1].key).toBe(calls[0].key);
  expect(calls[2].key).not.toBe(calls[0].key);
});

test("backend mode selection is environment-driven and injectable", async () => {
  const localCalls: string[] = [];
  const remoteCalls: string[] = [];
  const local = createMcpBackend({ env: {}, localInvoke: async (name) => { localCalls.push(name); return { local: true }; } });
  await local.invoke("aiqa_task_get", { taskId: "QA-0001" }, "key");
  expect(localCalls).toEqual(["aiqa_task_get"]);

  const remote = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (_input, init) => {
      remoteCalls.push(new Headers(init?.headers).get("idempotency-key") ?? "none");
      return new Response(JSON.stringify({ task: { data: {}, body: "" } }), { status: 200 });
    },
  });
  await remote.invoke("aiqa_task_get", { taskId: "QA-0001" }, "key");
  expect(localCalls).toEqual(["aiqa_task_get"]);
  expect(remoteCalls).toEqual(["none"]);
});

test("remote transport keeps one idempotency key across its retry", async () => {
  const keys: string[] = [];
  let attempts = 0;
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (_input, init) => {
      keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
      attempts += 1;
      if (attempts === 1) throw new Error("temporary network failure");
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await backend.invoke("aiqa_task_complete", { taskId: "QA-0001" }, "invocation-key");
  expect(keys).toEqual(["invocation-key", "invocation-key"]);
});

test("MCP path parameters cannot escape their route and encoded values stay one segment", async () => {
  const urls: string[] = [];
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await expect(backend.invoke("aiqa_task_get", { taskId: "../projects" }, "key")).rejects.toMatchObject({ status: 400 });
  await expect(backend.invoke("aiqa_lease_heartbeat", { leaseId: "../projects", leaseToken: "secret" }, "key")).rejects.toMatchObject({ status: 400 });
  await backend.invoke("aiqa_task_get", { taskId: "QA 0001" }, "key");
  expect(urls).toEqual(["https://aiqa.example/api/v1/tasks/QA%200001"]);
});

test("unexpected backend failures are generic and actionable failures are preserved without secrets", async () => {
  const server = createMcpServer({
    backend: {
      async invoke(name) {
        if (name === "aiqa_task_get") throw Object.assign(new Error("not found"), { status: 404 });
        throw new Error("private database detail principal-secret");
      },
    },
    requestId: () => "req-123",
  });
  const actionable = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0001" } }));
  expect(actionable.result.isError).toBe(true);
  expect(actionable.result.content[0].text).toContain("not found");
  const internal = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }));
  expect(internal.result.content[0].text).toContain("req-123");
  expect(internal.result.content[0].text).not.toContain("private database detail");
  expect(internal.result.content[0].text).not.toContain("principal-secret");
});

test("tool results omit every token-shaped field recursively", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return {
          token: "principal-secret",
          rawToken: "principal-secret",
          leaseToken: "lease-secret",
          nested: { accessToken: "access-secret", value: "safe" },
        };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0001" } }));
  const text = response.result.content[0].text;
  expect(text).not.toContain("principal-secret");
  expect(text).not.toContain("lease-secret");
  expect(text).not.toContain("access-secret");
  expect(JSON.parse(text)).toEqual({ nested: { value: "safe" } });
});

test("only a successful claim result preserves its top-level leaseToken", async () => {
  const server = createMcpServer({
    backend: {
      async invoke(name) {
        if (name === "aiqa_task_claim_next") {
          return { leaseToken: "claim-secret", nested: { leaseToken: "nested-secret" }, rawToken: "raw-secret" };
        }
        return { leaseToken: "should-not-leak", accessToken: "access-secret" };
      },
    },
  });
  const claim = await server.handle(rpc("tools/call", { name: "aiqa_task_claim_next", arguments: { taskId: "QA-0001" } }));
  expect(JSON.parse(claim.result.content[0].text)).toEqual({ leaseToken: "claim-secret", nested: {} });
  const heartbeat = await server.handle(rpc("tools/call", {
    name: "aiqa_lease_heartbeat",
    arguments: { leaseId: "lease-1", leaseToken: "input-secret" },
  }, 2));
  expect(heartbeat.result.content[0].text).not.toContain("should-not-leak");
  expect(heartbeat.result.content[0].text).not.toContain("access-secret");
  const release = await server.handle(rpc("tools/call", {
    name: "aiqa_lease_release",
    arguments: { leaseId: "lease-1", leaseToken: "input-secret" },
  }, 3));
  expect(release.result.content[0].text).not.toContain("should-not-leak");
});

test("every required MCP argument rejects an omitted value clearly", async () => {
  const server = createMcpServer({ backend: fakeBackend([]) });
  for (const tool of MCP_TOOLS) {
    const required = tool.inputSchema.required?.[0];
    if (!required) continue;
    const response = await server.handle(rpc("tools/call", { name: tool.name, arguments: {} }));
    expect(response.error).toMatchObject({ code: -32602 });
    expect(response.error.message).toContain(required);
  }
});

test("local aiqa_task_create refuses a medium/high duplicate with the choices; dupNew creates; dupReuse comments instead", async () => {
  const previousHome = process.env.AIQA_HOME;
  const home = fs.mkdtempSync(`${os.tmpdir()}/aiqa-mcp-dup-`);
  process.env.AIQA_HOME = home;
  try {
    runInit();
    const server = createMcpServer({ env: {} });
    const call = (args: Record<string, unknown>, id: number) => server.handle(rpc("tools/call", { name: "aiqa_task_create", arguments: { type: "bug", project: "web", ...args } }, id));
    const seed = { title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens it should not." };
    const dup = { title: "Search matcher over-matches tokens", description: "The dialog matcher flags tokens that are unrelated." };
    const created = JSON.parse((await call(seed, 1)).result.content[0].text) as { id: string };

    const refused = (await call(dup, 2)).result;
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(created.id);
    expect(refused.content[0].text).toContain("dupReuse");
    expect(refused.content[0].text).toContain("dupNew");

    const reused = JSON.parse((await call({ ...dup, dupReuse: created.id }, 3)).result.content[0].text) as { id: string };
    expect(reused.id).toBe(created.id);
    const list = JSON.parse((await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }, 4))).result.content[0].text) as { tasks: unknown[] };
    expect(list.tasks.length).toBe(1);

    const made = (await call({ ...dup, dupNew: true }, 5)).result;
    expect(made.isError).toBe(false);
  } finally {
    if (previousHome === undefined) delete process.env.AIQA_HOME; else process.env.AIQA_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("local backend returns API JSON and maps API errors without a network call", async () => {
  const previousHome = process.env.AIQA_HOME;
  const home = fs.mkdtempSync(`${os.tmpdir()}/aiqa-mcp-`);
  process.env.AIQA_HOME = home;
  try {
    runInit();
    const backend = createMcpBackend({
      env: {},
      fetchImpl: async () => { throw new Error("local MCP must not use fetch"); },
    });
    const localResult = await backend.invoke("aiqa_task_search", {}, "read-key");
    expect(localResult).toMatchObject({ tasks: [] });
    const remote = createMcpBackend({
      env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "remote-secret" },
      fetchImpl: async () => new Response(JSON.stringify(localResult), { status: 200 }),
    });
    await expect(remote.invoke("aiqa_task_search", {}, "read-key")).resolves.toEqual(localResult);
    await expect(backend.invoke("aiqa_task_get", { taskId: "QA-9999" }, "error-key"))
      .rejects.toMatchObject({ status: 404, message: "Task not found: QA-9999", requestId: expect.any(String) });
  } finally {
    if (previousHome === undefined) delete process.env.AIQA_HOME;
    else process.env.AIQA_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("MCP local routing depends on API v1 directly, not server/UI initialization", async () => {
  const source = await Bun.file(new URL("../src/mcp/index.ts", import.meta.url)).text();
  expect(source).not.toContain("../server/server");
  expect(source).toContain("API_V1_ROUTES");
});

test("MCP source has no executable escape capability beyond stdio, token-file auth, and remote transport", async () => {
  const source = await Bun.file(new URL("../src/mcp/index.ts", import.meta.url)).text();
  const exposed = MCP_TOOLS.map((tool) => tool.name);
  expect(exposed).not.toContain("aiqa_execute_shell");
  expect(exposed).not.toContain("aiqa_execute_sql");
  expect(exposed).not.toContain("aiqa_read_arbitrary_file");
  expect(exposed).not.toContain("aiqa_write_arbitrary_file");
  expect(exposed).not.toContain("aiqa_run_n8n_workflow");
  expect(source).not.toMatch(/child_process|bun:sqlite/);
  expect(source).not.toMatch(/\b(?:Bun\.)?spawn(?:Sync)?\s*\(|(?<!\.)\bexec(?:File|Sync)?\s*\(/);
  expect(source).not.toMatch(/\b(?:writeFile|rmSync|unlinkSync)\s*\(/);
  expect((source.match(/readFileSync/g) ?? []).length).toBe(1);
  expect(source).toContain("AIQA_TOKEN_FILE");
  expect(source).toContain("createRemoteClient");
});

test("configured token values are redacted from result strings and errors", async () => {
  const secret = "configured-principal-secret";
  const server = createMcpServer({
    env: { AIQA_TOKEN: secret },
    backend: {
      async invoke() { throw Object.assign(new Error(`backend leaked ${secret}`), { status: 400 }); },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0001" } }));
  expect(response.result.content[0].text).not.toContain(secret);
  expect(response.result.content[0].text).toContain("[REDACTED]");
});

test("task-create repo paths stay within the real allowed root", async () => {
  const calls: Array<{ name: string; args: unknown; key: string }> = [];
  const server = createMcpServer({ env: {}, backend: fakeBackend(calls) });
  const create = (repo: string, id: number) => server.handle(rpc("tools/call", {
    name: "aiqa_task_create",
    arguments: { type: "bug", project: "aiqa", title: "scope", description: "scope", repo },
  }, id));

  const traversal = await create(`${process.cwd()}/../outside`, 1);
  expect(traversal.result.content[0].text).toContain("allowed AIQA repository root");
  const absoluteOutside = await create(os.tmpdir(), 2);
  expect(absoluteOutside.result.content[0].text).toContain("allowed AIQA repository root");

  const outside = fs.mkdtempSync(`${os.tmpdir()}/aiqa-mcp-outside-`);
  const linkDir = fs.mkdtempSync(`${process.cwd()}/.aiqa-mcp-link-`);
  const link = `${linkDir}/repo`;
  fs.symlinkSync(outside, link);
  try {
    const symlinkOutside = await create(link, 3);
    expect(symlinkOutside.result.content[0].text).toContain("allowed AIQA repository root");
  } finally {
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  }

  const legitimate = await create(process.cwd(), 4);
  expect(legitimate.result.content[0].text).toContain(JSON.stringify({ ok: true }));
  expect(calls.at(-1)?.args).toMatchObject({ repo: fs.realpathSync(process.cwd()) });
});

test("tool-supplied lease tokens are redacted from MCP error content", async () => {
  const leaseToken = "caller-lease-secret";
  const server = createMcpServer({
    env: {},
    backend: { async invoke() { throw Object.assign(new Error(`server echoed ${leaseToken}`), { status: 400 }); } },
  });
  const response = await server.handle(rpc("tools/call", {
    name: "aiqa_lease_heartbeat",
    arguments: { leaseId: "lease-1", leaseToken },
  }));
  expect(response.result.content[0].text).not.toContain(leaseToken);
  expect(response.result.content[0].text).toContain("[REDACTED]");
});

test("local reads omit Idempotency-Key while mutations retain it", async () => {
  const previousHome = process.env.AIQA_HOME;
  const home = fs.mkdtempSync(`${os.tmpdir()}/aiqa-mcp-headers-`);
  const OriginalRequest = globalThis.Request;
  const requests: Request[] = [];
  globalThis.Request = class extends OriginalRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(input, init);
      requests.push(this);
    }
  } as typeof Request;
  process.env.AIQA_HOME = home;
  try {
    runInit();
    await invokeLocal("aiqa_task_search", {}, "read-key");
    await expect(invokeLocal("aiqa_task_complete", { taskId: "QA-9999" }, "mutation-key")).rejects.toMatchObject({ status: 404 });
    expect(requests[0].headers.get("Idempotency-Key")).toBeNull();
    expect(requests[1].headers.get("Idempotency-Key")).toBe("mutation-key");
  } finally {
    globalThis.Request = OriginalRequest;
    if (previousHome === undefined) delete process.env.AIQA_HOME;
    else process.env.AIQA_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("remote 404 errors preserve the server's actionable message", async () => {
  const client = createRemoteClient({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "remote-secret" },
    fetchImpl: async () => new Response(JSON.stringify({ error: "Task not found: QA-9999" }), { status: 404 }),
  });
  await expect(client.request("GET", "/tasks/QA-9999")).rejects.toMatchObject({ message: "Task not found: QA-9999" });
});

test("invocation-key storage evicts old entries at its bound", async () => {
  const calls: Array<{ name: string; args: unknown; key: string }> = [];
  const server = createMcpServer({ env: {}, backend: fakeBackend(calls) });
  const first = rpc("tools/call", { name: "aiqa_task_complete", arguments: { taskId: "QA-0001" } }, 1);
  await server.handle(first);
  for (let id = 2; id <= 1025; id++) {
    await server.handle(rpc("tools/call", { name: "aiqa_task_complete", arguments: { taskId: `QA-${String(id).padStart(4, "0")}` } }, id));
  }
  const firstKey = calls[0].key;
  await server.handle(first);
  expect(calls.at(-1)?.key).not.toBe(firstKey);
});

test("oversized MCP tool results return a bounded clean error result", async () => {
  const server = createMcpServer({
    env: { AIQA_REMOTE_MAX_BODY_BYTES: "128" },
    backend: { async invoke() { return "x".repeat(1024); } },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0001" } }));
  expect(response.result.isError).toBe(true);
  expect(response.result.content[0].text).toBe("AIQA tool result exceeds 128 bytes");
});

// --- AIQA-0132: MCP mirror of the closed-task default-hide --------------------------------------

test("aiqa_task_search hides done/archived tasks by default (AIQA-0132)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return {
          tasks: [
            { id: "QA-0001", status: "backlog" },
            { id: "QA-0002", status: "done" },
            { id: "QA-0003", status: "archived" },
          ],
          nextCursor: null,
        };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001"]);
  expect(payload.nextCursor).toBe(null);
});

test("aiqa_task_search with status 'all' keeps closed tasks (AIQA-0132 opt-in)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return { tasks: [{ id: "QA-0002", status: "done" }, { id: "QA-0001", status: "backlog" }], nextCursor: null };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { status: "all" } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id).sort()).toEqual(["QA-0001", "QA-0002"]);
});

test("aiqa_task_search with an explicit non-closed status passes through untouched (AIQA-0132)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return { tasks: [{ id: "QA-0005", status: "in_progress" }], nextCursor: null };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { status: "in_progress" } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0005"]);
});

test("status 'all' sentinel is dropped from the remote query; real statuses pass through (AIQA-0132)", async () => {
  const urls: string[] = [];
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });
  await backend.invoke("aiqa_task_search", { status: "all" }, "key");
  await backend.invoke("aiqa_task_search", { status: "done" }, "key");
  await backend.invoke("aiqa_task_search", {}, "key");
  expect(urls).toEqual([
    "https://aiqa.example/api/v1/tasks",
    "https://aiqa.example/api/v1/tasks?status=done",
    "https://aiqa.example/api/v1/tasks",
  ]);
});

test("non-search results are never filtered by the closed-task default (AIQA-0132)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return { task: { data: { status: "done" } }, body: "" };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0002" } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.task.data.status).toBe("done");
});

// --- Muse review fixes on the AIQA-0132 MCP mirror ---------------------------------------------

test("aiqa_task_search fills the caller's page across backend pages instead of returning short pages (Muse P1, AIQA-0132)", async () => {
  const pages = [
    { tasks: [{ id: "QA-0001", status: "backlog" }, { id: "QA-0002", status: "done" }], nextCursor: "cursor-2" },
    { tasks: [{ id: "QA-0003", status: "backlog" }, { id: "QA-0004", status: "done" }], nextCursor: "cursor-3" },
    { tasks: [{ id: "QA-0005", status: "backlog" }], nextCursor: null },
  ];
  const seenCursors: Array<unknown> = [];
  const server = createMcpServer({
    backend: {
      async invoke(_name: string, args: Record<string, unknown>) {
        seenCursors.push((args as { cursor?: unknown }).cursor);
        return pages[seenCursors.length - 1];
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { limit: 2 } }));
  const payload = JSON.parse(response.result.content[0].text);
  // Both closed tasks never surface; the open hits of page 1 AND page 2 fill the caller's page,
  // so the boundary never hands out a short page with a non-null cursor for this case.
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001", "QA-0003"]);
  expect(payload.nextCursor).toBe("cursor-3");
  // Fill happened at the page-2 boundary: exactly two backend calls, no third fetch.
  expect(seenCursors).toEqual([undefined, "cursor-2"]);
});

test("aiqa_task_search fetches no extra page once the caller's limit is filled (Muse P1, AIQA-0132)", async () => {
  let calls = 0;
  const server = createMcpServer({
    backend: {
      async invoke() {
        calls++;
        return { tasks: [{ id: "QA-0001", status: "backlog" }, { id: "QA-0002", status: "done" }], nextCursor: "cursor-2" };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { limit: 1 } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001"]);
  expect(payload.nextCursor).toBe("cursor-2");
  expect(calls).toBe(1);
});

test("an empty-string status is treated as absent: default-hide applies (Muse P2, AIQA-0132)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return { tasks: [{ id: "QA-0001", status: "backlog" }, { id: "QA-0002", status: "done" }], nextCursor: null };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { status: "" } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001"]);
});

test("an empty/null status sends no status query param to the remote backend (Muse P2, AIQA-0132)", async () => {
  const urls: string[] = [];
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ tasks: [], nextCursor: null }), { status: 200 });
    },
  });
  await backend.invoke("aiqa_task_search", { status: "" }, "key");
  await backend.invoke("aiqa_task_search", { status: null }, "key");
  expect(urls).toEqual([
    "https://aiqa.example/api/v1/tasks",
    "https://aiqa.example/api/v1/tasks",
  ]);
});

test("a single all-closed backend window never yields an empty default page: fetch-ahead walks to open tasks (Muse P1, AIQA-0132)", async () => {
  const pages = [
    { tasks: [{ id: "QA-0002", status: "done" }, { id: "QA-0004", status: "done" }], nextCursor: "cursor-2" },
    { tasks: [{ id: "QA-0005", status: "backlog" }], nextCursor: null },
  ];
  let calls = 0;
  const server = createMcpServer({
    backend: {
      async invoke() {
        return pages[calls++];
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0005"]);
  expect(payload.nextCursor).toBe(null);
  expect(calls).toBe(2);
});

// --- Oracle round-2 fixes on the AIQA-0132 MCP mirror -------------------------------------------

test("default fill uses the RAW backend page size, not the post-filter open count (Oracle finding 1, AIQA-0132)", async () => {
  const pages = [
    { tasks: [{ id: "QA-0001", status: "backlog" }, { id: "QA-0002", status: "done" }], nextCursor: "cursor-2" },
    { tasks: [{ id: "QA-0003", status: "backlog" }, { id: "QA-0004", status: "backlog" }], nextCursor: null },
  ];
  const seenCursors: Array<unknown> = [];
  const server = createMcpServer({
    backend: {
      async invoke(_name: string, args: Record<string, unknown>) {
        seenCursors.push((args as { cursor?: unknown }).cursor);
        return pages[seenCursors.length - 1];
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }));
  const payload = JSON.parse(response.result.content[0].text);
  // First mixed page has ONE open task; the raw page size is 2, so the boundary keeps fetching
  // until 2 open tasks are collected — an under-filled default page while open work remains
  // behind the cursor was exactly the round-1 defect.
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001", "QA-0003", "QA-0004"]);
  expect(payload.nextCursor).toBe(null);
  expect(seenCursors).toEqual([undefined, "cursor-2"]);
});

test("the page cap performs at most 25 backend requests — never a 26th (Oracle defect A, AIQA-0132)", async () => {
  let calls = 0;
  const server = createMcpServer({
    backend: {
      async invoke() {
        calls++;
        // Endless closed pages: every page persists a cursor, so only the cap stops the walk.
        return { tasks: [{ id: `QA-00${calls}0`, status: "done" }], nextCursor: `page-${calls + 1}` };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { limit: 1 } }));
  const payload = JSON.parse(response.result.content[0].text);
  expect(calls).toBe(25);
  expect(payload.tasks).toEqual([]);
  // Progress is guaranteed, just chunked: the emitted cursor points at the first unconsumed page.
  expect(payload.nextCursor).toBe("page-26");
});

test("a whitespace-padded 'status: all' behaves exactly like the opt-in sentinel (Oracle defect B, AIQA-0132)", async () => {
  const server = createMcpServer({
    backend: {
      async invoke() {
        return { tasks: [{ id: "QA-0001", status: "backlog" }, { id: "QA-0002", status: "done" }], nextCursor: null };
      },
    },
  });
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: { status: " all " } }));
  const payload = JSON.parse(response.result.content[0].text);
  // The boundary must NOT filter closed tasks for a padded "all": routing (normalizedSearch -> no
  // status param) and filtering (collectOpenTasks) derive from ONE searchStatusMode decision.
  expect(payload.tasks.map((t: { id: string }) => t.id)).toEqual(["QA-0001", "QA-0002"]);
});

test("whitespace-padded explicit statuses are sent trimmed; padded and bare 'all' send no status param (Oracle defect B, AIQA-0132)", async () => {
  const urls: string[] = [];
  const backend = createMcpBackend({
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "principal-secret" },
    fetchImpl: async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ tasks: [], nextCursor: null }), { status: 200 });
    },
  });
  await backend.invoke("aiqa_task_search", { status: " all " }, "key");
  await backend.invoke("aiqa_task_search", { status: " done " }, "key");
  expect(urls).toEqual([
    "https://aiqa.example/api/v1/tasks",
    "https://aiqa.example/api/v1/tasks?status=done",
  ]);
});
