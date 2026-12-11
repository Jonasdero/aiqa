import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, __closeCachedDbForTests } from "../src/core/db";
import { eventsJsonlPath } from "../src/core/paths";
import { localHumanContext } from "../src/core/context";
import { DEFAULT_PRIORITY, nowIso, type TaskData } from "../src/core/task";
import { addTaskLink } from "../src/core/task-links";
import { createPapercut, createRegression, createTask, createVerificationRun, insertEvent, loadTask, updatePapercutStatus, updateTask } from "../src/core/store";
import { enqueueOutbox } from "../src/core/outbox";
import { writeEventsJsonl } from "../src/core/git";
import { withIdempotency } from "../src/server/idempotency";
import { API_V1_ROUTES } from "../src/server/api-v1";
import { createMcpServer, type McpBackend } from "../src/mcp";
import { runRemoteCommand, type RemoteFetch } from "../src/core/remote";
import { redactHeaders, redactString, redactValue } from "../src/core/redact";

const SECRET_CASES = [
  { label: "aiqa pat", value: "aiqa_pat_" + "a".repeat(40) },
  { label: "aiqa lease", value: "aiqa_lease_" + "l".repeat(40) },
  { label: "bearer jwt", value: "Bearer " + ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiJwaGFzZTE2In0", "sig"].join(".") },
  { label: "github classic pat", value: "ghp_" + "b".repeat(36) },
  { label: "github fine-grained pat", value: "github_pat_" + "c".repeat(22) + "_" + "d".repeat(59) },
  { label: "openai key", value: "sk-proj-" + "e".repeat(48) },
  { label: "anthropic key", value: "sk-ant-" + "f".repeat(48) },
  { label: "oauth refresh token", value: "1//" + "r".repeat(32) },
  { label: "aws access key", value: "AKIA" + "IOSFODNN7EXAMPLE" },
  { label: "slack bot token", value: "xoxb-" + "1".repeat(12) + "-" + "2".repeat(12) + "-" + "f".repeat(24) },
  { label: "url credential", value: "https://phase16-user:phase16-pass@example.test/private" },
  { label: "dotenv dsn", value: "DATABASE_URL=postgres://phase16-user:phase16-dbpass@example.test/db" },
  { label: "api key assignment", value: "API-Key=phase16-api-key-secret" },
  { label: "cookie header", value: "Cookie: phase16_session=phase16-cookie-secret" },
  { label: "set-cookie header", value: "Set-Cookie: phase16_session=phase16-cookie-secret; HttpOnly" },
  { label: "authorization header", value: "Authorization: Basic phase16-authorization-secret" },
  {
    label: "private key",
    value: [
      "-----BEGIN OPENSSH PRIVATE KEY-----",
      "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB",
      "-----END OPENSSH PRIVATE KEY-----",
    ].join("\n"),
  },
] as const;

const FALSE_POSITIVE_PROSE = [
  "Document token bucket behavior, passwordless login, secret-sharing workflow,",
  "credential rotation policy, and API key naming conventions without embedding values.",
].join(" ");

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-phase16-redaction-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function rpc(method: string, params?: unknown, id: number | string = 1) {
  return JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function escaped(secret: string): string {
  return JSON.stringify(secret).slice(1, -1);
}

function leakLabels(text: string): string[] {
  return SECRET_CASES
    .filter(({ value }) => {
      const once = escaped(value);
      const twice = escaped(once);
      return text.includes(value) || text.includes(once) || text.includes(twice);
    })
    .map(({ label }) => label);
}

function leaksBySurface(surfaces: Record<string, string>): string[] {
  return Object.entries(surfaces).flatMap(([surface, text]) => leakLabels(text).map((label) => `${surface}: ${label}`));
}

function secretBlob(): string {
  return SECRET_CASES.map(({ label, value }) => `${label}=${value}`).join("\n");
}

function fields(overrides: Partial<Omit<TaskData, "id">> = {}): Omit<TaskData, "id"> {
  const at = nowIso();
  return {
    type: "bug",
    project: "aiqa",
    status: "backlog",
    risk: "medium",
    priority: DEFAULT_PRIORITY,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: at,
    updated_at: at,
    parent_id: null,
    role: "task",
    ...overrides,
  };
}

function createPhase16Task(): string {
  return createTask(fields(), "# Phase 16 redaction\n", { type: "bug", project: "aiqa" }, localHumanContext());
}

test("Phase 16 redacts regression command before DB persistence while preserving ordinary title prose", () => {
  const taskId = createPhase16Task();
  const secret = SECRET_CASES.find((item) => item.label === "openai key")?.value ?? SECRET_CASES[0].value;
  const title = "Investigate ordinary command output";
  const id = createRegression(taskId, {
    mode: "manual",
    command: `verify --cmd "echo ${secret}"`,
    expected: "exit code 0",
    title,
    created_at: nowIso(),
  }, null);

  const row = getDb().query("SELECT mode, command, expected, title, body FROM regressions WHERE id=?").get(id) as {
    mode: string;
    command: string;
    expected: string;
    title: string;
    body: string;
  };

  expect(row.command).not.toContain(secret);
  expect(row.command).toContain("[REDACTED]");
  expect(row.mode).toBe("manual");
  expect(row.expected).toBe("exit code 0");
  expect(row.title).toBe(title);
  expect(row.body).toBe(`# ${title}\n`);
});

test("Phase 16 redacts required secret formats recursively without false positives or adversarial slowdown", async () => {
  const adversarialNearMisses = Array.from(
    { length: 2_000 },
    (_, index) => `token bucket passwordless secretariat credentialish api-keyword ${index}`
  ).join("\n");
  const backend: McpBackend = {
    async invoke() {
      return {
        prose: FALSE_POSITIVE_PROSE,
        nested: {
          array: SECRET_CASES.map(({ label, value }) => ({ label, line: `captured ${value}` })),
        },
        adversarialNearMisses,
      };
    },
  };
  const server = createMcpServer({ backend });

  const started = performance.now();
  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_get", arguments: { taskId: "QA-0001" } }));
  const elapsedMs = performance.now() - started;
  const text = JSON.stringify(response);

  expect(elapsedMs).toBeLessThan(500);
  expect(text).toContain(FALSE_POSITIVE_PROSE);
  expect(leaksBySurface({ "mcp result": text })).toEqual([]);
});

test("Phase 16 redacts raw DB persistence and events.jsonl projection", async () => {
  const taskId = createPhase16Task();
  const db = getDb();
  const compactSecret = SECRET_CASES.find((item) => item.label === "aws access key")?.value ?? SECRET_CASES[0].value;

  insertEvent(db, "phase16.event", taskId, {
    output: secretBlob(),
    nested: { values: [SECRET_CASES[0].value, { line: SECRET_CASES[1].value }] },
    prose: FALSE_POSITIVE_PROSE,
  });
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-08-01T00:00:00.000Z",
    $command: "phase16.corrupt",
    $task_id: taskId,
    $detail: `not-json ${compactSecret}`,
  });
  createVerificationRun(taskId, {
    command: "phase16 verification",
    exitCode: 0,
    output: secretBlob(),
    commitHash: "",
    created_at: nowIso(),
  });
  enqueueOutbox(db, {
    eventType: "task.completed",
    aggregateType: "task",
    aggregateId: taskId,
    discriminator: "phase16-redaction",
    payload: { state: compactSecret, phase: "phase16" },
  });

  const request = new Request("http://localhost/api/v1/tasks/QA-0001/verifications", {
    method: "POST",
    headers: { "content-type": "application/json", "Idempotency-Key": "phase16-idempotency" },
    body: JSON.stringify({ output: secretBlob(), prose: FALSE_POSITIVE_PROSE }),
  });
  await withIdempotency(db, localHumanContext(), "phase16.persistence", "required", request, new URL(request.url), () => ({
    status: 201,
    json: { verification: { id: "VR-PHASE16", output: secretBlob(), prose: FALSE_POSITIVE_PROSE } },
  }));
  writeEventsJsonl();

  const surfaces = {
    events: JSON.stringify(db.query("SELECT detail FROM events ORDER BY id").all()),
    verification: JSON.stringify(db.query("SELECT output FROM verification_runs ORDER BY seq").all()),
    outbox: JSON.stringify(db.query("SELECT payload,last_error FROM outbox ORDER BY seq").all()),
    idempotency: JSON.stringify(db.query("SELECT response_body FROM idempotency_records").all()),
    "events.jsonl": fs.readFileSync(eventsJsonlPath(), "utf8"),
  };

  expect(Object.values(surfaces).join("\n")).toContain(FALSE_POSITIVE_PROSE);
  expect(leaksBySurface(surfaces)).toEqual([]);
});

test("Phase 16 redacts capture-time task-link, papercut, actor, verification, and attempt writes", () => {
  const previousActor = process.env.AIQA_ACTOR;
  const actor = "aiqa_pat_" + "z".repeat(40);
  process.env.AIQA_ACTOR = actor;
  try {
    const taskId = createPhase16Task();
    // task_links.external_id is deliberately exempt from redaction: it is the lookup key backing
    // the UNIQUE constraint, so redacting it would collapse distinct provider ids onto the same
    // placeholder (collisions) and break exact lookup and removal. It is never "restored" later,
    // so it must be stored verbatim. url/metadata are not keys, so they stay redacted.
    const linkExternalId = "lin_api_" + "x".repeat(24);
    const linkUrlSecret = SECRET_CASES.find((item) => item.label === "github classic pat")!.value;
    addTaskLink(getDb(), taskId, {
      system: "linear",
      relation: "issue",
      externalId: linkExternalId,
      url: `https://linear.app/issues/PHASE16?token=${linkUrlSecret}`,
      metadata: JSON.stringify({ token: actor, blob: secretBlob() }),
    });
    const papercutId = createPapercut({ source: "codex", category: "workflow", message: "phase16", project: "aiqa" });
    updatePapercutStatus(papercutId, "resolved", { resolution: `fixed with ${actor}` });
    createVerificationRun(taskId, { command: "phase16", exitCode: 0, output: "ok", commitHash: "", created_at: nowIso() });

    let task = loadTask(taskId);
    updateTask(taskId, { ...task.data, status: "ready_for_ai" }, task.body, "phase16.ready", {});
    task = loadTask(taskId);
    updateTask(taskId, { ...task.data, status: "in_progress" }, task.body, "phase16.start", {});

    const db = getDb();
    const link = db.query("SELECT external_id, url, metadata FROM task_links WHERE task_id=?").get(taskId) as {
      external_id: string;
      url: string;
      metadata: string;
    };
    const papercut = db.query("SELECT resolution FROM papercuts WHERE id=?").get(papercutId) as { resolution: string };
    const actors = db.query(
      "SELECT actor FROM events WHERE task_id=? UNION ALL SELECT actor FROM verification_runs WHERE task_id=? UNION ALL SELECT actor FROM attempts WHERE task_id=?"
    ).all(taskId, taskId, taskId) as Array<{ actor: string | null }>;

    expect(link.external_id).toBe(linkExternalId);
    expect(link.url).toContain("https://linear.app/issues/PHASE16");
    expect(link.url).not.toContain(linkUrlSecret);
    expect(link.metadata).not.toContain(actor);
    expect(leaksBySurface({ "task link url": link.url, "task link metadata": link.metadata })).toEqual([]);
    expect(papercut.resolution).not.toContain(actor);
    expect(actors.length).toBeGreaterThan(0);
    expect(actors.every(({ actor: value }) => value !== actor && !value?.includes(actor))).toBe(true);
  } finally {
    if (previousActor === undefined) delete process.env.AIQA_ACTOR;
    else process.env.AIQA_ACTOR = previousActor;
  }
});

test("Phase 16 redacts MCP error envelopes", async () => {
  const backend: McpBackend = {
    async invoke() {
      throw Object.assign(new Error(`validation failed with ${secretBlob()}`), { status: 400 });
    },
  };
  const server = createMcpServer({ backend, requestId: () => "req-phase16" });

  const response = await server.handle(rpc("tools/call", { name: "aiqa_task_search", arguments: {} }));

  expect(response.result.isError).toBe(true);
  expect(leaksBySurface({ "mcp error": JSON.stringify(response) })).toEqual([]);
});

test("Phase 16 redacts nested values, generic headers, and secret assignments directly", () => {
  const nested = redactValue({
    details: {
      lease: SECRET_CASES.find((item) => item.label === "aiqa lease")?.value,
      refresh: SECRET_CASES.find((item) => item.label === "oauth refresh token")?.value,
      prose: FALSE_POSITIVE_PROSE,
    },
  }, { keyAware: false });
  const headers = redactHeaders({
    Authorization: "Basic phase16-authorization-secret",
    "X-API-Key": "phase16-api-key-secret",
    Cookie: "phase16_session=phase16-cookie-secret",
    "Set-Cookie": "phase16_session=phase16-cookie-secret; HttpOnly",
    "X-Request-Id": "phase16-request",
  });
  const text = JSON.stringify({
    nested,
    headers,
    assignments: redactString("PHASE16_TOKEN=phase16-token-secret REFRESH_TOKEN=phase16-refresh-secret"),
    prose: FALSE_POSITIVE_PROSE,
  });

  expect(text).toContain(FALSE_POSITIVE_PROSE);
  expect(leaksBySurface({ helpers: text })).toEqual([]);
  expect(headers["X-Request-Id"]).toBe("phase16-request");
});

test("Phase 16 central redaction masks nested secret keys and sensitive headers", () => {
  const secret = SECRET_CASES.find((item) => item.label === "aiqa pat")?.value ?? SECRET_CASES[0].value;
  const prose = "ordinary prose remains unchanged";
  const value = redactValue({
    levelOne: [{ levelTwo: { apiKey: secret, prose } }],
  });
  const headers = redactHeaders({
    Authorization: "Bearer phase16-authorization",
    Cookie: "phase16-cookie=secret",
    "Set-Cookie": "phase16-cookie=secret; HttpOnly",
    "API-Key": "phase16-api-key",
    Accept: "application/json",
  });

  expect(value.levelOne[0].levelTwo.apiKey).toBe("[REDACTED]");
  expect(value.levelOne[0].levelTwo.prose).toBe(prose);
  expect(headers.Authorization).toBe("[REDACTED]");
  expect(headers.Cookie).toBe("[REDACTED]");
  expect(headers["Set-Cookie"]).toBe("[REDACTED]");
  expect(headers["API-Key"]).toBe("[REDACTED]");
  expect(headers.Accept).toBe("application/json");
});

test("Phase 16 gates assignment masking by value shape and covers current token families", () => {
  const opaque = ["api_" + "a".repeat(24), "rt_" + "r".repeat(24), "lin_api_" + "l".repeat(24)].join(" ");
  const text = redactString(`lower bearer ${"b".repeat(20)} ${opaque}`);

  expect(text).not.toContain("bearer " + "b".repeat(20));
  expect(text).not.toContain("api_" + "a".repeat(24));
  expect(text).not.toContain("rt_" + "r".repeat(24));
  expect(text).not.toContain("lin_api_" + "l".repeat(24));
  expect(redactString("token: bucket key:value monkey:banana")).toBe("token: bucket key:value monkey:banana");
  expect(redactString("password: bucket")).toBe("password: bucket");
  expect(redactString("password: hunter2SECRETvalue")).toContain("password: [REDACTED]");
  expect(redactString('PASSWORD="correct horse battery staple"')).toBe('PASSWORD="[REDACTED]"');
  expect(redactValue({ token: "bucket", key: "value", monKEY: "banana", password: "bucket" })).toEqual({
    token: "bucket",
    key: "value",
    monKEY: "banana",
    password: "bucket",
  });
});

test("redactString leaves strings shorter than the minimum matchable secret length unchanged", () => {
  expect(redactString("a://a:")).toBe("a://a:"); // 6 chars, short URL-credential shape
  expect(redactString("Cookie:")).toBe("Cookie:"); // 7 chars, short cookie shape
  expect(redactString("APIKey:")).toBe("APIKey:"); // 7 chars, short api-key shape
  expect(redactString("Author:")).toBe("Author:"); // 7 chars, short authorization-like fragment
  expect(redactString("Bearer ")).toBe("Bearer "); // 7 chars, short bearer fragment
  expect(redactString("ghp_123")).toBe("ghp_123"); // 7 chars, short github-token-like fragment
  expect(redactString("a=bcdef")).toBe("a=bcdef"); // 7 chars, short secret-assignment fragment
  expect(redactString("a=b")).toBe("a=b"); // trivially short secret-assignment fragment
  expect(redactString("-----BE")).toBe("-----BE"); // 7 chars, short private-key marker fragment
});

test("redactString redacts an 8-char secret shape but not its 7-char prefix", () => {
  expect(redactString("Cookie:x")).toContain("[REDACTED]");
  expect(redactString("Cookie:")).not.toContain("[REDACTED]");
  expect(redactString("a://a:a@")).toContain("[REDACTED]");
  expect(redactString("a://a:a")).not.toContain("[REDACTED]");
});

test("redactString still applies literal secrets shorter than the length guard", () => {
  expect(redactString("hi", ["hi"])).toBe("[REDACTED]");
});

test("Phase 16 preserves only the remote lease credential request fields and claim response", async () => {
  const leaseToken = "aiqa_lease_" + "q".repeat(40);
  const transmittedBodies: string[] = [];
  const fetchImpl: RemoteFetch = async (input, init) => {
    const url = new URL(String(input));
    transmittedBodies.push(String(init?.body ?? ""));
    if (url.pathname.endsWith("/claim")) {
      return jsonResponse({ leaseId: "LEASE-PHASE16", leaseToken, expiresAt: "2026-08-01T00:00:00.000Z", versionAtClaim: 1 });
    }
    return jsonResponse({ leaseId: "LEASE-PHASE16", expiresAt: "2026-08-01T00:00:00.000Z", versionAtClaim: 1 });
  };
  const options = {
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "phase16-api-token", AIQA_LEASE_TOKEN: leaseToken },
    fetchImpl,
    output: { stdout: () => {}, stderr: () => {} },
  };

  await runRemoteCommand("lease", ["acquire", "QA-0001", "--json"], options);
  await runRemoteCommand("lease", ["heartbeat", "LEASE-PHASE16"], options);
  await runRemoteCommand("lease", ["release", "LEASE-PHASE16"], options);
  await runRemoteCommand("lease", ["abandon", "LEASE-PHASE16", "--reason", "phase16"], options);
  await runRemoteCommand("move", ["QA-0001", "ready_for_ai"], options);

  expect(transmittedBodies.filter((body) => body.includes("leaseToken")).length).toBe(4);
  expect(transmittedBodies.filter((body) => body.includes(leaseToken)).length).toBe(4);
  expect(transmittedBodies.join("\n")).not.toContain("[REDACTED]");
});

test("Phase 16 redacts remote verification output before network transmission and API persistence", async () => {
  const transmittedBodies: string[] = [];
  const fetchImpl: RemoteFetch = async (_input, init) => {
    transmittedBodies.push(String(init?.body ?? ""));
    return jsonResponse({ verification: { id: "VR-REMOTE", exitCode: 0, commitHash: "" } }, 201);
  };
  await runRemoteCommand("verify", [
    "record",
    "QA-0001",
    "--command",
    "phase16 remote verification",
    "--exit-code",
    "0",
    "--output",
    `${secretBlob()}\nraw phase16-auth-token`,
  ], {
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "phase16-auth-token" },
    fetchImpl,
    output: { stdout: () => {}, stderr: () => {} },
  });

  const taskId = createPhase16Task();
  const route = API_V1_ROUTES.find((candidate) => candidate.name === "POST /api/v1/tasks/:id/verifications");
  if (!route) throw new Error("missing verification route");
  const url = new URL(`http://localhost/api/v1/tasks/${taskId}/verifications`);
  const req = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "phase16 api verification", exitCode: 0, output: secretBlob(), commitHash: "" }),
  });
  const result = await route.handler([taskId], { req, url, requestContext: localHumanContext() });
  expect(result.status).toBe(201);

  const surfaces = {
    "remote request body": transmittedBodies.join("\n"),
    "api verification row": JSON.stringify(getDb().query("SELECT output FROM verification_runs ORDER BY seq").all()),
  };

  expect(leaksBySurface(surfaces)).toEqual([]);
  expect(surfaces["remote request body"]).not.toContain("phase16-auth-token");
});
