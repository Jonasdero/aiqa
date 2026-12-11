import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runNew } from "../src/commands/new";
import { listTasks } from "../src/commands/list";
import { showTaskJson } from "../src/commands/show";
import { __closeCachedDbForTests } from "../src/core/db";
import { createRemoteClient, runRemoteCommand, type RemoteFetch } from "../src/core/remote";

const taskData = {
  id: "QA-0001",
  type: "bug",
  project: "aiqa",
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
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  parent_id: null,
  role: "task",
  version: 1,
};

const taskBody = "# Remote task\n\n## Context\nA task.\n";
const lease = {
  leaseId: "LEASE-0001",
  taskId: "QA-0001",
  principalId: null,
  acquiredAt: "2026-01-01T00:00:00.000Z",
  heartbeatAt: "2026-01-01T00:00:00.000Z",
  expiresAt: "2026-01-01T01:00:00.000Z",
  releasedAt: null,
  versionAtClaim: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function defaultRemoteResponse(input: RequestInfo | URL, init?: RequestInit): Response {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  if (method === "GET" && url.pathname.endsWith("/tasks")) return jsonResponse({ tasks: [], nextCursor: null, limit: 50, cap: 100 });
  if (method === "GET" && /\/tasks\/[^/]+$/.test(url.pathname)) {
    return jsonResponse({ task: { data: taskData, body: taskBody, title: "Remote task", zone: "local" } });
  }
  if (method === "POST" && url.pathname.endsWith("/reviews")) {
    return jsonResponse({
      id: "REV-0001",
      taskId: "QA-0001",
      reviewerPrincipalId: "PR-0001",
      reviewerActor: "reviewer",
      reviewedCommit: "",
      reviewedDiffHash: "",
      verdict: "approved",
      findings: "",
      createdAt: "2026-01-01T00:00:00.000Z",
    });
  }
  if (url.pathname.endsWith("/reviews")) return jsonResponse({ reviews: [] });
  if (url.pathname.endsWith("/links")) return jsonResponse({ links: [] });
  if (url.pathname.endsWith("/projects")) return jsonResponse({ projects: ["aiqa"] });
  if (url.pathname.endsWith("/principals")) return jsonResponse({ principals: [] });
  if (url.pathname.endsWith("/verifications")) return jsonResponse({ verification: { id: "VR-0001", exitCode: 0 } }, 201);
  if (url.pathname.endsWith("/claim")) return jsonResponse({ ...lease, leaseToken: "lease-secret" });
  if (url.pathname.endsWith("/heartbeat") || url.pathname.endsWith("/release") || url.pathname.endsWith("/abandon")) return jsonResponse(lease);
  if (url.pathname.endsWith("/tokens")) return jsonResponse({ token: "minted-secret", id: "TOK-0001", principalId: "PR-0001", scopes: [], zones: ["local"], expiresAt: "2026-02-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" }, 201);
  if (url.pathname.endsWith("/revoke")) return jsonResponse({ id: "TOK-0001", principalId: "PR-0001", revokedAt: "2026-01-01T00:00:00.000Z" });
  if (url.pathname.endsWith("/tasks")) return jsonResponse({ id: "QA-0001" }, 201);
  if (url.pathname.endsWith("/comments") || url.pathname.endsWith("/complete")) return jsonResponse({ ok: true });
  return jsonResponse({ ok: true });
}

function options(fetchImpl: RemoteFetch, overrides: Record<string, string> = {}) {
  return {
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-secret", AIQA_LEASE_TOKEN: "lease-secret", ...overrides },
    fetchImpl,
    output: { stdout: () => {}, stderr: () => {} },
  };
}

afterEach(() => {
  delete process.env.AIQA_HOME;
  __closeCachedDbForTests();
});

test("remote-capable commands never open the local DB", async () => {
  const calls: string[] = [];
  const fetchImpl: RemoteFetch = async (input, init) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return defaultRemoteResponse(input, init);
  };
  const env = { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-secret", AIQA_LEASE_TOKEN: "lease-secret", AIQA_HOME: "/definitely/not/a/real/aiqa-home" };
  const evidenceFile = path.join(os.tmpdir(), `aiqa-remote-evidence-${process.pid}.png`);
  fs.writeFileSync(evidenceFile, Buffer.from("not-a-real-png"));
  const cases: Array<[string, string[]]> = [
    ["list", ["--json"]],
    ["show", ["QA-0001", "--json"]],
    ["new", ["bug", "--project", "aiqa", "--title", "Remote", "--description", "Task"]],
    ["move", ["QA-0001", "ready_for_ai"]],
    ["done", ["QA-0001"]],
    ["comment", ["QA-0001", "remote note"]],
    ["lease", ["acquire", "QA-0001"]],
    ["lease", ["heartbeat", "LEASE-0001"]],
    ["lease", ["release", "LEASE-0001"]],
    ["lease", ["abandon", "LEASE-0001", "--reason", "cleanup"]],
    ["lease", ["force-release", "LEASE-0001", "--reason", "cleanup"]],
    ["review", ["submit", "QA-0001", "--verdict", "approved"]],
    ["review", ["list", "QA-0001", "--json"]],
    ["link", ["add", "QA-0001", "--system", "github", "--relation", "issue", "--external-id", "1"]],
    ["link", ["list", "QA-0001", "--json"]],
    ["link", ["rm", "QA-0001", "--system", "github", "--relation", "issue", "--external-id", "1"]],
    ["verify", ["QA-0001", "--cmd", "true"]],
    ["verify", ["record", "QA-0001", "--command", "true", "--exit-code", "0"]],
    ["attach", ["QA-0001", "--file", evidenceFile]],
    ["project", ["list"]],
    ["principal", ["list"]],
    ["principal", ["add", "Remote", "--type", "agent"]],
    ["principal", ["token", "mint", "PR-0001", "--scopes", "task:read", "--zones", "local"]],
    ["principal", ["token", "revoke", "TOK-0001"]],
  ];
  for (const [command, args] of cases) {
    await runRemoteCommand(command, args, { ...options(fetchImpl), env });
  }
  // one request per command, plus the task GET that `verify <id> --cmd` makes to learn the task's repo
  expect(calls.length).toBe(cases.length + 1);
  fs.rmSync(evidenceFile, { force: true });
});

test("AIQA_TOKEN_FILE wins over AIQA_TOKEN and trims trailing whitespace", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-remote-token-"));
  const tokenFile = path.join(dir, "token");
  fs.writeFileSync(tokenFile, "file-secret\n\t");
  const headers: Headers[] = [];
  const fetchImpl: RemoteFetch = async (input, init) => {
    headers.push(new Headers(init?.headers));
    return defaultRemoteResponse(input, init);
  };
  await runRemoteCommand("list", ["--json"], options(fetchImpl, { AIQA_TOKEN_FILE: tokenFile }));
  expect(headers[0]?.get("authorization")).toBe("Bearer file-secret");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("AIQA_TOKEN is the fallback and argv token flags are rejected", async () => {
  const fetchImpl: RemoteFetch = async (input, init) => defaultRemoteResponse(input, init);
  await runRemoteCommand("list", ["--json"], options(fetchImpl));
  await expect(runRemoteCommand("list", ["--token=argv-secret"], options(fetchImpl))).rejects.toThrow(
    "token command-line flags are not supported"
  );
});

test("auth token never appears in output or errors", async () => {
  const secret = "auth-secret";
  const output = { stdout: [] as string[], stderr: [] as string[] };
  const fetchImpl: RemoteFetch = async () => jsonResponse({ error: `internal ${secret}`, requestId: "req-123" }, 500);
  await expect(
    runRemoteCommand("list", [], { ...options(fetchImpl), output: { stdout: (line) => output.stdout.push(line), stderr: (line) => output.stderr.push(line) } })
  ).rejects.toThrow("requestId=req-123");
  expect([...output.stdout, ...output.stderr].join("\n")).not.toContain(secret);
  try {
    await createRemoteClient(options(fetchImpl)).request("GET", "/tasks");
  } catch (error) {
    expect(String(error)).not.toContain(secret);
  }
});

test("auth token is redacted from network errors", async () => {
  const secret = "auth-secret";
  const client = createRemoteClient(options(async () => { throw new Error(`connection failed for ${secret}`); }));
  await expect(client.request("GET", "/tasks")).rejects.not.toThrow(secret);
});

test("mutating retries reuse one idempotency key and separate invocations get new keys", async () => {
  const keys: string[] = [];
  let attempt = 0;
  const fetchImpl: RemoteFetch = async (input, init) => {
    keys.push(new Headers(init?.headers).get("idempotency-key") ?? "");
    attempt++;
    if (attempt % 2 === 1) throw new Error("temporary network failure");
    return defaultRemoteResponse(input, init);
  };
  await runRemoteCommand("done", ["QA-0001"], options(fetchImpl));
  await runRemoteCommand("done", ["QA-0001"], options(fetchImpl));
  expect(keys.length).toBe(4);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[2]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[3]);
});

test.each([
  [401, "not authenticated (check AIQA_TOKEN_FILE)"],
  [403, "missing scope task:read"],
  [404, "not found"],
  [409, "version conflict"],
])("maps HTTP %s without leaking the raw response", async (status, expected) => {
  const client = createRemoteClient(options(async () => jsonResponse({ error: expected, requestId: "req-err" }, status)));
  await expect(client.request("GET", "/tasks")).rejects.toThrow(expected);
  await expect(client.request("GET", "/tasks")).rejects.toThrow(expected);
});

test("maps 500 to a generic error with requestId only", async () => {
  const client = createRemoteClient(options(async () => jsonResponse({ error: "private raw body", requestId: "req-500" }, 500)));
  await expect(client.request("GET", "/tasks")).rejects.toThrow("requestId=req-500");
  await expect(client.request("GET", "/tasks")).rejects.not.toThrow("private raw body");
});

test("remote list and show JSON preserve local shapes", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-remote-parity-"));
  process.env.AIQA_HOME = home;
  const id = runNew("bug", { project: "aiqa", title: "Remote parity", description: "Shape parity" });
  const localList = listTasks({});
  const localShow = showTaskJson(id);
  __closeCachedDbForTests();
  const fetchImpl: RemoteFetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/tasks")) return jsonResponse({ tasks: [{ data: localList[0], body: localShow.body, title: localList[0].title, zone: "local" }] });
    return jsonResponse({ task: { data: localShow.data, body: localShow.body, title: localList[0].title, zone: "local" } });
  };
  const listOutput: string[] = [];
  const showOutput: string[] = [];
  await runRemoteCommand("list", ["--json"], { ...options(fetchImpl), output: { stdout: (line) => listOutput.push(line), stderr: () => {} } });
  await runRemoteCommand("show", [id, "--json"], { ...options(fetchImpl), output: { stdout: (line) => showOutput.push(line), stderr: () => {} } });
  expect(JSON.parse(listOutput[0])).toEqual(localList);
  const { blocked: _blocked, ...expectedRemoteShow } = localShow;
  expect(JSON.parse(showOutput[0])).toEqual(expectedRemoteShow);
  fs.rmSync(home, { recursive: true, force: true });
});

test("next and unrelated commands fail explicitly before any local access", async () => {
  const fetchImpl: RemoteFetch = async () => {
    throw new Error("fetch must not be called");
  };
  await expect(runRemoteCommand("next", [], options(fetchImpl))).rejects.toThrow(
    "next is not supported in remote mode"
  );
});

test("rejects unsafe remote URLs and warns on explicit non-loopback HTTP opt-in", () => {
  const base = { AIQA_TOKEN: "auth-secret" };
  expect(() => createRemoteClient({ env: { ...base, AIQA_URL: "https://user:pass@remote.example" } })).toThrow(/credentials/i);
  expect(() => createRemoteClient({ env: { ...base, AIQA_URL: "ftp://remote.example" } })).toThrow(/http.*https/i);
  expect(() => createRemoteClient({ env: { ...base, AIQA_URL: "http://remote.example" } })).toThrow(/HTTPS/i);
  expect(() => createRemoteClient({ env: { ...base, AIQA_URL: "http://127.0.0.1:3000" } })).not.toThrow();
  const stderr: string[] = [];
  createRemoteClient({
    env: { ...base, AIQA_URL: "http://remote.example", AIQA_ALLOW_INSECURE_URL: "1" },
    output: { stderr: (line) => stderr.push(line) },
  });
  expect(stderr.join("\n")).toMatch(/WARNING.*bearer token.*cleartext/i);
});

test("network errors expose no raw cause-chain or property reference containing the token", async () => {
  const secret = "auth-secret";
  const request = new Request("https://remote.example/api/v1/tasks", { headers: { Authorization: `Bearer ${secret}` } });
  const cause = Object.assign(new Error(`connection failed for ${secret}`), { request, headers: request.headers });
  const client = createRemoteClient(options(async () => { throw cause; }));
  let thrown: unknown;
  try { await client.request("GET", "/tasks"); } catch (error) { thrown = error; }
  const seen = new Set<object>();
  const walk = (value: unknown): string => {
    if (value === null || (typeof value !== "object" && typeof value !== "function")) return String(value);
    if (seen.has(value as object)) return "[CYCLE]";
    seen.add(value as object);
    const record = value as Record<string, unknown>;
    return [JSON.stringify(value), ...Object.getOwnPropertyNames(value).map((key) => `${key}=${walk(record[key])}`)].join("|");
  };
  expect(walk(thrown)).not.toContain(secret);
});

test("bounds remote timeout and response body size", async () => {
  const timeoutClient = createRemoteClient(options(async (_input, init) => new Promise<Response>((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  }), { AIQA_REMOTE_TIMEOUT_MS: "5" }));
  await expect(timeoutClient.request("GET", "/tasks")).rejects.toThrow(/timed out|remote request failed/i);
  const bodyClient = createRemoteClient(options(async () => new Response("0123456789"), { AIQA_REMOTE_MAX_BODY_BYTES: "4" }));
  await expect(bodyClient.request("GET", "/tasks")).rejects.toThrow(/response body.*size|exceeds/i);
});

test.each([
  ["empty", new Response("", { status: 204 })],
  ["non-JSON", new Response("not-json", { status: 200 })],
  ["non-object", jsonResponse([])],
])("rejects successful %s responses as protocol errors", async (_label, response) => {
  const client = createRemoteClient(options(async () => response));
  await expect(client.request("GET", "/tasks")).rejects.toThrow(/protocol error.*status/i);
});

test("review submit validates the successful response before dereferencing it", async () => {
  const output: string[] = [];
  const fetchImpl: RemoteFetch = async () => jsonResponse({});
  await expect(runRemoteCommand("review", ["submit", "QA-0001", "--verdict", "approved"], { ...options(fetchImpl), output: { stdout: (line) => output.push(line), stderr: () => {} } })).rejects.toThrow(/review response/i);
  expect(output).toEqual([]);
});

test("verify rejects missing ids and flag values before executing or fetching", async () => {
  let calls = 0;
  const fetchImpl: RemoteFetch = async () => { calls++; return defaultRemoteResponse("https://aiqa.example/api/v1/tasks"); };
  await expect(runRemoteCommand("verify", [], options(fetchImpl))).rejects.toThrow(/Usage: aiqa verify/);
  await expect(runRemoteCommand("verify", ["QA-0001", "--cmd"], options(fetchImpl))).rejects.toThrow(/--cmd.*require|Usage/i);
  await expect(runRemoteCommand("verify", ["record"], options(fetchImpl))).rejects.toThrow(/Usage: aiqa verify/);
  expect(calls).toBe(0);
});

test("remote non-trivial parity maps hierarchy and reviews and omits unavailable fields", async () => {
  const { addDependency, addRelated, createVerificationRun } = await import("../src/core/store");
  const { getDb, __closeCachedDbForTests: closeDb } = await import("../src/core/db");
  const { submitReview } = await import("../src/core/reviews");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-remote-nontrivial-"));
  process.env.AIQA_HOME = home;
  const dependency = runNew("bug", { project: "aiqa", title: "Dependency", description: "Blocking task" });
  const related = runNew("bug", { project: "aiqa", title: "Related", description: "Related task" });
  const parent = runNew("bug", { project: "aiqa", title: "Parent", description: "Parent task", role: "epic" });
  const id = runNew("bug", { project: "aiqa", title: "Remote parity rich", description: "Non-trivial task", parent, repo: process.cwd() });
  addDependency(id, dependency);
  addRelated(id, related);
  createVerificationRun(id, { command: "true", exitCode: 0, output: "ok", commitHash: "", created_at: new Date().toISOString() });
  submitReview(getDb(), id, { requestId: "test", principalId: null, actor: "reviewer", principalType: "human", scopes: [], zones: ["*"] } as never, { verdict: "approved" });
  const localList = listTasks({});
  const localSummary = localList.find((item) => item.id === id);
  const localShow = showTaskJson(id);
  closeDb();
  const { blocked: _blocked, childProgress: _childProgress, ...sharedSummary } = localSummary!;
  const remoteTask = { data: localShow.data, body: localShow.body, title: localSummary?.title, zone: "local", parent: localShow.parent, children: [] };
  const fetchImpl: RemoteFetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith(`/tasks/${id}/reviews`)) return jsonResponse({ reviews: localShow.reviews });
    if (url.pathname.endsWith(`/tasks/${id}`)) return jsonResponse(remoteTask);
    return jsonResponse({ tasks: [{ data: sharedSummary, title: localSummary?.title }] });
  };
  const listOutput: string[] = [];
  const showOutput: string[] = [];
  await runRemoteCommand("list", ["--json"], { ...options(fetchImpl), output: { stdout: (line) => listOutput.push(line), stderr: () => {} } });
  await runRemoteCommand("show", [id, "--json"], { ...options(fetchImpl), output: { stdout: (line) => showOutput.push(line), stderr: () => {} } });
  const remoteList = JSON.parse(listOutput[0]);
  const remoteShow = JSON.parse(showOutput[0]);
  expect(remoteList).toEqual([sharedSummary]);
  expect(remoteList[0].blocked).toBeUndefined();
  expect(remoteList[0].childProgress).toBeUndefined();
  expect(remoteShow.parent).toEqual(localShow.parent);
  expect(remoteShow.reviews).toEqual(localShow.reviews);
  expect(remoteShow.dependsOn).toBeUndefined();
  expect(remoteShow.related).toBeUndefined();
  expect(remoteShow.verificationRuns).toBeUndefined();
  expect(remoteShow.attempts).toBeUndefined();
  expect(remoteShow.scopeCheck).toBeUndefined();
  expect(remoteShow.blocked).toBeUndefined();
  fs.rmSync(home, { recursive: true, force: true });
});

test("remote verify records the task's own repo HEAD, not the aiqa store HEAD", async () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-remote-verify-repo-"));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-remote-verify-home-"));
  process.env.AIQA_HOME = home;
  try {
    const g = (a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf8" });
    g(["init", "-q"]);
    g(["config", "user.email", "t@example.com"]);
    g(["config", "user.name", "T"]);
    fs.writeFileSync(path.join(repo, "a"), "1");
    g(["add", "."]);
    g(["commit", "-q", "-m", "init"]);
    const head = g(["rev-parse", "HEAD"]).trim();
    let posted: any;
    const fetchImpl: RemoteFetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET") === "GET" && /\/tasks\/[^/]+$/.test(url.pathname)) {
        return jsonResponse({ task: { data: { ...taskData, repo }, body: taskBody, title: "t", zone: "local" } });
      }
      if (url.pathname.endsWith("/verifications")) posted = JSON.parse(String(init?.body));
      return defaultRemoteResponse(input, init);
    };
    await runRemoteCommand("verify", ["QA-0001", "--cmd", "true"], options(fetchImpl));
    expect(posted.commitHash).toBe(head);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
