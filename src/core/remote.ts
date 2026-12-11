/* eslint-disable @typescript-eslint/no-explicit-any */
import crypto from "node:crypto";
import fs from "node:fs";
import { defaultExec, currentCommitHash } from "../commands/verify";
import { headOfRepoPaths } from "./store";
import { parseFlags } from "./flags";
import { redactString, redactValue } from "./redact";

export type RemoteFetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
type Output = { stdout: (line: string) => void; stderr: (line: string) => void };
export type RemoteOptions = {
  env?: Record<string, string | undefined>;
  fetchImpl?: RemoteFetch;
  output?: Partial<Output>;
  idempotencyKey?: string;
};

const DEFAULT_REMOTE_TIMEOUT_MS = 30_000;
export const DEFAULT_REMOTE_MAX_BODY_BYTES = 10 * 1024 * 1024;

export function remoteMaxBodyBytes(env: Record<string, string | undefined>): number {
  return positiveEnvNumber(env, "AIQA_REMOTE_MAX_BODY_BYTES", DEFAULT_REMOTE_MAX_BODY_BYTES);
}

function positiveEnvNumber(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = envValue(env, name);
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

export class RemoteHttpError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = "RemoteHttpError";
  }
}

function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const value = env[name];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveToken(env: Record<string, string | undefined>): string {
  const file = envValue(env, "AIQA_TOKEN_FILE");
  const token = file ? fs.readFileSync(file, "utf8").trim() : envValue(env, "AIQA_TOKEN")?.trim();
  if (!token) throw new Error("remote mode requires AIQA_TOKEN_FILE or AIQA_TOKEN");
  return token;
}

function rejectTokenArgs(args: string[]): void {
  if (args.some((arg) => /^--(?:token|lease-token|aiqa-token|token-file)(?:=|$)/.test(arg))) {
    throw new Error("token command-line flags are not supported; use AIQA_TOKEN_FILE or AIQA_TOKEN");
  }
}

export function rejectLeaseTokenArgs(args: string[]): void {
  if (args.some((arg) => /^--(?:token|lease-token)(?:=|$)/.test(arg))) {
    throw new Error("lease token command-line flags are not supported; use AIQA_LEASE_TOKEN.");
  }
}

function safeMessage(message: string, token: string): string {
  return redactString(message.replaceAll(token, "[REDACTED]"));
}

function isRecord(value: unknown): value is Record<string, any> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function restoreExternalIds(original: unknown, redacted: unknown): unknown {
  if (Array.isArray(original) && Array.isArray(redacted)) return redacted.map((item, index) => restoreExternalIds(original[index], item));
  if (!isRecord(original) || !isRecord(redacted)) return redacted;
  const result = { ...redacted };
  if (typeof original.externalId === "string") result.externalId = original.externalId;
  for (const key of Object.keys(original)) {
    if (key in result) result[key] = restoreExternalIds(original[key], result[key]);
  }
  return result;
}

function requestIdFrom(response: Response, body: unknown): string | undefined {
  const header = response.headers.get("x-request-id");
  if (header) return header;
  return isRecord(body) && typeof body.requestId === "string" ? body.requestId : undefined;
}

function protocolError(status: number, requestId: string | undefined, detail: string, token: string): Error {
  const suffix = requestId ? `, requestId=${requestId}` : "";
  return new Error(safeMessage(`remote protocol error (status=${status}${suffix}): ${detail}`, token));
}

function responseObject(value: unknown, label: string): Record<string, any> {
  if (!isRecord(value)) throw new Error(`remote protocol error: invalid ${label} response`);
  return value;
}

function responseArray(value: unknown, label: string): any[] {
  if (!Array.isArray(value)) throw new Error(`remote protocol error: invalid ${label} response`);
  return value;
}

function responseFields(value: unknown, label: string, fields: string[]): Record<string, any> {
  const record = responseObject(value, label);
  const missing = fields.filter((field) => record[field] === undefined || record[field] === null);
  if (missing.length > 0) throw new Error(`remote protocol error: invalid ${label} response (missing ${missing.join(", ")})`);
  return record;
}

function loopbackHost(hostname: string): boolean {
  return ["localhost", "127.0.0.1", "::1"].includes(hostname.toLowerCase().replace(/^\[|\]$/g, ""));
}

function validateBaseUrl(baseUrl: string, env: Record<string, string | undefined>, stderr: (line: string) => void): string {
  let parsed: URL;
  try { parsed = new URL(baseUrl); } catch { throw new Error("AIQA_URL must be a valid URL"); }
  if (parsed.username || parsed.password) throw new Error("AIQA_URL must not contain embedded credentials");
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("AIQA_URL scheme must be http or https");
  if (parsed.protocol === "http:" && !loopbackHost(parsed.hostname)) {
    if (envValue(env, "AIQA_ALLOW_INSECURE_URL") !== "1") {
      throw new Error("AIQA_URL must use HTTPS for non-loopback hosts (set AIQA_ALLOW_INSECURE_URL=1 to explicitly accept bearer-token cleartext risk)");
    }
    stderr("WARNING: AIQA_ALLOW_INSECURE_URL=1 sends the bearer token over cleartext HTTP; use HTTPS whenever possible.");
  }
  return parsed.href.replace(/\/$/, "");
}

async function readResponseBody(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`remote response body exceeds ${maxBytes} bytes`);
      }
      chunks.push(chunk);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return new TextDecoder().decode(bytes);
}

function responseError(status: number, body: unknown): RemoteHttpError {
  const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : "";
  if (status === 401) return new RemoteHttpError(status, message || "not authenticated (check AIQA_TOKEN_FILE)");
  if (status === 403) return new RemoteHttpError(status, message || "forbidden");
  if (status === 404) return new RemoteHttpError(status, message || "not found");
  if (status === 409) return new RemoteHttpError(status, message || "conflict");
  if (status >= 500) {
    const requestId = body && typeof body === "object" && typeof (body as { requestId?: unknown }).requestId === "string"
      ? (body as { requestId: string }).requestId
      : "unknown";
    return new RemoteHttpError(status, `remote service failure (requestId=${requestId})`);
  }
  return new RemoteHttpError(status, message || `remote request failed (${status})`);
}

function assertSupportedCommand(command: string, args: string[]): void {
  const sub = args[0];
  const supported = command === "list" || command === "show" || command === "new" || command === "move" || command === "done" || command === "comment" || command === "attach" || command === "verify" ||
    (command === "lease" && ["acquire", "heartbeat", "release", "abandon", "force-release"].includes(sub)) ||
    (command === "review" && ["submit", "list"].includes(sub)) ||
    (command === "link" && ["add", "list", "rm"].includes(sub)) ||
    (command === "project" && sub === "list") ||
    (command === "principal" && (sub === "list" || sub === "add" || (sub === "token" && ["mint", "list", "revoke"].includes(args[1]))));
  if (!supported) remoteUnsupported(command === "lease" || command === "review" || command === "link" || command === "project" || command === "principal" ? `${command} ${sub ?? ""}`.trim() : command);
}

export function isRemoteMode(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(envValue(env, "AIQA_URL"));
}

export function createRemoteClient(options: RemoteOptions = {}) {
  const env = options.env ?? process.env;
  const baseUrl = envValue(env, "AIQA_URL");
  if (!baseUrl) throw new Error("AIQA_URL is required for remote mode");
  const output: Output = {
    stdout: options.output?.stdout ?? ((line) => console.log(line)),
    stderr: options.output?.stderr ?? ((line) => console.error(line)),
  };
  const root = validateBaseUrl(baseUrl, env, output.stderr);
  const token = resolveToken(env);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = positiveEnvNumber(env, "AIQA_REMOTE_TIMEOUT_MS", DEFAULT_REMOTE_TIMEOUT_MS);
  const maxBodyBytes = remoteMaxBodyBytes(env);
  const idempotencyKey = options.idempotencyKey ?? crypto.randomUUID();

  async function request(method: string, path: string, body?: unknown, contentType = "application/json"): Promise<Record<string, any>> {
    const headers = new Headers({ Authorization: `Bearer ${token}` });
    if (body !== undefined) headers.set("Content-Type", contentType);
    if (method !== "GET") headers.set("Idempotency-Key", idempotencyKey);
    const credentialBearingBody = isRecord(body) && typeof body.leaseToken === "string";
    const requestBody = body === undefined
      ? undefined
      : body instanceof Uint8Array
        ? (body as unknown as BodyInit)
        : JSON.stringify(redactValue(body, {
          keyAware: false,
          literalSecrets: [token],
          ...((credentialBearingBody || (isRecord(body) && typeof body.externalId === "string"))
            ? { preserveTopLevelKeys: [ ...(credentialBearingBody ? ["leaseToken"] : []), ...(isRecord(body) && typeof body.externalId === "string" ? ["externalId"] : []) ] }
            : {}),
        }));
    let response!: Response;
    let text = "";
    for (let attempt = 0; attempt < 2; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      let fetchCompleted = false;
      try {
        const init: RequestInit = { method, headers, signal: controller.signal, ...(requestBody === undefined ? {} : { body: requestBody }) };
        response = await fetchImpl(`${root}/api/v1${path}`, init);
        fetchCompleted = true;
        text = await readResponseBody(response, maxBodyBytes);
        clearTimeout(timeout);
        break;
      } catch (error) {
        clearTimeout(timeout);
        const message = controller.signal.aborted
          ? `remote request timed out after ${timeoutMs}ms`
          : error instanceof Error ? error.message : "network failure";
        if (!fetchCompleted && attempt === 0) continue;
        const prefix = fetchCompleted ? "remote response read failed" : "remote request failed";
        // The raw error is deliberately not attached as `cause`: it can reference the bearer token.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(safeMessage(`${prefix}: ${message}`, token));
      }
    }
    let parsed: unknown;
    try { parsed = text ? JSON.parse(text) : undefined; } catch {
      parsed = undefined;
    }
    if (!response.ok) {
      const error = responseError(response.status, parsed);
      error.message = safeMessage(error.message, token);
      throw error;
    }
    if (parsed === undefined) throw protocolError(response.status, requestIdFrom(response, parsed), text ? "expected valid JSON object response" : "empty response body", token);
    if (!isRecord(parsed)) throw protocolError(response.status, requestIdFrom(response, parsed), "expected a JSON object response", token);
    const preserveLeaseTokenResponse = response.status === 200 && method === "POST" && /^\/tasks\/[^/]+\/claim$/.test(path);
    const redacted = redactValue(parsed, {
      keyAware: false,
      ...(preserveLeaseTokenResponse ? { preserveTopLevelKeys: ["leaseToken"] } : {}),
    });
    return restoreExternalIds(parsed, redacted) as Record<string, any>;
  }

  return { request, output };
}

function flagString(flags: Record<string, string | boolean>, name: string): string | undefined {
  return typeof flags[name] === "string" ? flags[name] : undefined;
}

function requireValue(value: string | undefined, usage: string): string {
  if (!value) throw new Error(`Usage: ${usage}`);
  return value;
}

function taskSummary(item: any): any {
  const summary = responseObject(item, "task summary");
  const result = { ...(summary.data ?? summary), title: summary.title ?? "" };
  if (result.childProgress === undefined && summary.childProgress !== undefined) result.childProgress = summary.childProgress;
  if (result.blocked === undefined && typeof summary.blocked === "boolean") result.blocked = summary.blocked;
  return result;
}

function showResult(item: any): any {
  const task = item.task === undefined ? item : responseObject(item.task, "task");
  const validatedTask = responseFields(task, "task", ["data", "body"]);
  const result: any = { data: validatedTask.data, body: validatedTask.body };
  if (typeof task.blocked === "boolean") result.blocked = task.blocked;
  if (task.parent) result.parent = task.parent;
  if (Array.isArray(task.children) && task.children.length > 0) {
    result.subtasks = { done: task.children.filter((child: any) => child.status === "done").length, total: task.children.length, items: task.children };
  }
  return result;
}

function validateVerifyArgs(args: string[]): void {
  const [sub, id, ...rest] = args;
  const record = sub === "record";
  const taskId = record ? id : sub;
  requireValue(taskId, record ? "aiqa verify record <id>" : "aiqa verify <id> --cmd <command>");
  const flagName = record ? "command" : "cmd";
  const flagArgs = record ? rest : [id, ...rest];
  const flagIndex = flagArgs.indexOf(`--${flagName}`);
  if (flagIndex !== -1 && (flagArgs[flagIndex + 1] === undefined || flagArgs[flagIndex + 1].startsWith("--"))) {
    throw new Error(`--${flagName} requires a non-empty value`);
  }
}

function leaseOutput(lease: any): any {
  const validated = responseFields(lease, "lease", ["leaseId", "expiresAt", "versionAtClaim"]);
  return {
    leaseId: validated.leaseId,
    leaseToken: validated.leaseToken,
    expiresAt: validated.expiresAt,
    versionAtClaim: validated.versionAtClaim,
  };
}

function remoteUnsupported(name: string): never {
  throw new Error(`${name} is not supported in remote mode`);
}

export async function runRemoteCommand(command: string, args: string[], options: RemoteOptions = {}): Promise<void> {
  if (command === "lease" || (command === "move" && args.some((arg) => /^--lease-token(?:=|$)/.test(arg)))) {
    rejectLeaseTokenArgs(args);
  }
  rejectTokenArgs(args);
  assertSupportedCommand(command, args);
  if (command === "verify") validateVerifyArgs(args);
  const client = createRemoteClient(options);
  const { request, output } = client;
  const json = (value: unknown) => output.stdout(JSON.stringify(value));
  const leaseToken = () => (options.env ?? process.env).AIQA_LEASE_TOKEN?.trim();

  if (command === "list") {
    const { flags } = parseFlags(args);
    const query = new URLSearchParams();
    if (typeof flags.status === "string") query.set("status", flags.status);
    if (typeof flags.project === "string") query.set("project", flags.project);
    const tasks: any[] = [];
    let cursor: string | null = null;
    do {
      if (cursor) query.set("cursor", cursor);
      const response = await request("GET", `/tasks${query.size ? `?${query}` : ""}`);
      tasks.push(...responseArray(response.tasks, "task list").map(taskSummary));
      const nextCursor = typeof response?.nextCursor === "string" ? response.nextCursor : null;
      if (nextCursor === cursor) break;
      cursor = nextCursor;
    } while (cursor);
    if (flags.json) json(tasks); else for (const task of tasks) output.stdout(`${task.id} [${task.status}] ${task.project} ${task.risk} ${task.title}`);
    return;
  }
  if (command === "show") {
    const [id, ...rest] = args;
    const response = await request("GET", `/tasks/${requireValue(id, "aiqa show <id> [--json]")}`);
    const result = showResult(response);
    const legacyTaskEnvelope = isRecord(response.task);
    const inlineReviews = legacyTaskEnvelope ? response.task.reviews : undefined;
    const reviewsResponse = !legacyTaskEnvelope ? await request("GET", `/tasks/${requireValue(id, "aiqa show <id> [--json]")}/reviews`) : undefined;
    const reviews = responseArray(inlineReviews ?? reviewsResponse?.reviews ?? [], "review list");
    if (reviews.length > 0) result.reviews = reviews;
    if (parseFlags(rest).flags.json) json(result); else output.stdout(String(result.body ?? ""));
    return;
  }
  if (command === "new") {
    const [type, ...rest] = args;
    const { flags } = parseFlags(rest);
    for (const f of ["dup-reuse", "dup-related"]) if (flags[f] === true) throw new Error(`--${f} requires a task id value`);
    const on = (v: unknown) => v === true || v === "true";
    // --related-to is a "related but distinct" decision plus a link: the server's dupRelated does both.
    const related = typeof flags["dup-related"] === "string" ? flags["dup-related"] : typeof flags["related-to"] === "string" ? flags["related-to"] : undefined;
    const body = {
      type,
      project: flags.project,
      title: flags.title,
      description: flags.description,
      ...(typeof flags.risk === "string" ? { risk: flags.risk } : {}),
      ...(typeof flags.repo === "string" ? { repo: flags.repo } : {}),
      ...(typeof flags.branch === "string" ? { branch: flags.branch } : {}),
      ...(typeof flags.parent === "string" ? { parentId: flags.parent } : {}),
      ...(typeof flags.zone === "string" ? { zone: flags.zone } : {}),
      ...(flags.role === "epic" ? { role: "epic" } : {}),
      ...(typeof flags["dup-reuse"] === "string" ? { dupReuse: flags["dup-reuse"] } : {}),
      ...(related !== undefined ? { dupRelated: related } : {}),
      ...(on(flags["dup-new"]) ? { dupNew: true } : {}),
      ...(on(flags["dup-dismiss"]) ? { dupDismiss: true } : {}),
      ...(flags["dup-check"] === "review" ? { dupCheck: "review" } : {}),
      ...(on(flags["no-dup-check"]) ? { noDupCheck: true } : {}),
      ...(flags["regression-required"] !== undefined ? { regressionRequired: flags["regression-required"] === true || flags["regression-required"] === "true" } : {}),
    };
    const response = await request("POST", "/tasks", redactValue(body));
    output.stdout(String(response?.id));
    return;
  }
  if (command === "move") {
    const [id, status, ...rest] = args;
    const { flags } = parseFlags(rest);
    await request("POST", `/tasks/${requireValue(id, "aiqa move <id> <status>")}/move`, {
      status: requireValue(status, "aiqa move <id> <status>"),
      ...(flags.force === true ? { force: true } : {}),
      ...(leaseToken() ? { leaseToken: leaseToken() } : {}),
    });
    output.stdout(`${id} -> ${status}`);
    return;
  }
  if (command === "done") {
    const id = requireValue(args[0], "aiqa done <id>");
    await request("POST", `/tasks/${id}/complete`);
    output.stdout(`${id} -> done`);
    return;
  }
  if (command === "comment") {
    const id = requireValue(args[0], "aiqa comment <id> <...words>");
    await request("POST", `/tasks/${id}/comments`, { text: redactString(args.slice(1).join(" ")) });
    output.stdout(`${id} comment added`);
    return;
  }
  if (command === "lease") {
    const [sub, id, ...rest] = args;
    const { flags } = parseFlags(rest);
    if (sub === "acquire") {
      const response = await request("POST", `/tasks/${requireValue(id, "aiqa lease acquire <task-id>")}/claim`, typeof flags["ttl-ms"] === "string" ? { ttlMs: Number(flags["ttl-ms"]) } : {});
      if (flags.json) json(leaseOutput(response));
      else { output.stdout(`Lease ${response.leaseId} acquired for ${id}, expires ${response.expiresAt} -- token shown once only, save it now:`); output.stdout(String(response.leaseToken)); }
      return;
    }
    if (sub === "heartbeat" || sub === "release" || sub === "abandon") {
      const token = leaseToken();
      if (!token) throw new Error("A lease token is required: set AIQA_LEASE_TOKEN.");
      const body = { leaseToken: token, ...(sub === "heartbeat" && typeof flags["ttl-ms"] === "string" ? { ttlMs: Number(flags["ttl-ms"]) } : {}), ...(sub === "abandon" && typeof flags.reason === "string" ? { reason: redactString(flags.reason) } : {}) };
      const response = await request("POST", `/leases/${requireValue(id, `aiqa lease ${sub} <lease-id>`)}/${sub}`, body);
      output.stdout(`${response.leaseId ?? id} ${sub === "heartbeat" ? "heartbeat -> expires " + response.expiresAt : sub + "ed"}`);
      return;
    }
    if (sub === "force-release") {
      const reason = flagString(flags, "reason");
      if (!reason) throw new Error("--reason is required");
      const response = await request("POST", `/leases/${requireValue(id, "aiqa lease force-release <lease-id>")}/force-release`, { reason: redactString(reason) });
      output.stdout(`${response.leaseId ?? id} force-released`);
      return;
    }
    remoteUnsupported(`lease ${sub ?? "list"}`);
  }
  if (command === "review") {
    const [sub, id, ...rest] = args;
    const { flags } = parseFlags(rest);
    if (sub === "submit") {
      const response = await request("POST", `/tasks/${requireValue(id, "aiqa review submit <task-id>")}/reviews`, { verdict: flags.verdict, ...(typeof flags.findings === "string" ? { findings: redactString(flags.findings) } : {}) });
      const review = responseFields(response, "review", ["id", "verdict", "reviewerActor"]);
      if (flags.json) json(review); else output.stdout(`${review.id} [${review.verdict}] by ${review.reviewerActor} for ${id}`);
      return;
    }
    if (sub === "list") {
      const response = await request("GET", `/tasks/${requireValue(id, "aiqa review list <task-id>")}/reviews`);
      const reviews = responseArray(response.reviews, "review list").map((review) => responseFields(review, "review", ["id", "verdict", "reviewerActor"]));
      if (flags.json) json(reviews); else for (const review of reviews) output.stdout(`${review.id} [${review.verdict}] by ${review.reviewerActor} at ${review.createdAt} ${review.current ? "CURRENT" : "STALE"}`);
      return;
    }
    remoteUnsupported(`review ${sub ?? ""}`.trim());
  }
  if (command === "link") {
    const [sub, id, ...rest] = args;
    const { flags } = parseFlags(rest);
    if (sub === "add" || sub === "rm") {
      const body = redactValue({ system: flags.system, relation: flags.relation, externalId: flags["external-id"], ...(typeof flags.url === "string" ? { url: flags.url } : {}), ...(typeof flags.metadata === "string" ? { metadata: flags.metadata } : {}) }, { preserveTopLevelKeys: ["externalId"] });
      const response = await request(sub === "add" ? "POST" : "DELETE", `/tasks/${requireValue(id, "aiqa link <add|rm> <task-id>")}/links`, body);
      if (sub === "add") output.stdout(`${response.id} ${id} -> ${response.system}/${response.relation}/${response.externalId}`); else output.stdout(`${id} link removed ${body.system}/${body.relation}/${body.externalId}`);
      return;
    }
    if (sub === "list") {
      const response = await request("GET", `/tasks/${requireValue(id, "aiqa link list <task-id>")}/links`);
      const links = response?.links ?? [];
      if (flags.json) json(links); else for (const link of links) output.stdout(`${link.id} ${link.system}/${link.relation}/${link.externalId}${link.url ? ` ${link.url}` : ""}`);
      return;
    }
    remoteUnsupported("link parent/related/detach");
  }
  if (command === "verify") {
    const [sub, id, ...rest] = args;
    const record = sub === "record";
    const taskId = record ? id : sub;
    const flagArgs = record ? rest : [id, ...rest];
    const { flags } = parseFlags(flagArgs);
    const commandText = flagString(flags, record ? "command" : "cmd");
    const exitCode = record ? Number(flags["exit-code"]) : undefined;
    const execution = !record ? defaultExec(requireValue(commandText, "--cmd is required")) : undefined;
    const verificationOutput = record ? (flagString(flags, "output") ?? "") : execution!.output;
    // Pin evidence to the task's own repo (as local verify does) so it is not born stale; the
    // remote only exposes the task's `repo` field. Lookup failure falls back to the store HEAD.
    let taskHead: string | undefined;
    if (!record && flags["commit-hash"] === undefined) {
      try {
        const repo = showResult(await request("GET", `/tasks/${requireValue(taskId, "aiqa verify <id>")}`)).data?.repo;
        if (typeof repo === "string" && repo.trim()) taskHead = headOfRepoPaths([repo]) ?? undefined;
      } catch {
        taskHead = undefined;
      }
    }
    const response = await request("POST", `/tasks/${requireValue(taskId, "aiqa verify record <id>")}/verifications`, {
      command: redactString(requireValue(commandText, "--command/--cmd is required")),
      exitCode: record ? exitCode : execution!.exitCode,
      output: redactString(verificationOutput),
      commitHash: flagString(flags, "commit-hash") ?? (record ? "" : (taskHead ?? currentCommitHash())),
    });
    const verification = responseFields(response.verification ?? response, "verification", ["id", "exitCode"]);
    output.stdout(`${verification.id} exit=${verification.exitCode} commit=${verification.commitHash || "(no commit)"}`);
    return;
  }
  if (command === "attach") {
    const [id, ...rest] = args;
    const { flags } = parseFlags(rest);
    const file = requireValue(flagString(flags, "file"), "aiqa attach <id> --file <path>");
    const png = fs.readFileSync(file);
    const query = typeof flags.caption === "string" ? `?caption=${encodeURIComponent(redactString(flags.caption))}` : "";
    const response = await request("POST", `/tasks/${requireValue(id, "aiqa attach <id>")}/evidence${query}`, png, "image/png");
    const evidence = Array.isArray(response?.evidence) ? response.evidence : [];
    output.stdout(String(evidence.at(-1) ?? "evidence attached"));
    return;
  }
  if (command === "project") {
    const [sub, ...rest] = args;
    if (sub !== "list") remoteUnsupported(`project ${sub ?? ""}`.trim());
    const { flags } = parseFlags(rest);
    const response = await request("GET", "/projects");
    if (flags.json) json(response?.projects ?? []); else for (const project of response?.projects ?? []) output.stdout(String(project));
    return;
  }
  if (command === "principal") {
    const [sub, ...rest] = args;
    if (sub === "list") {
      const response = await request("GET", "/principals");
      for (const principal of response?.principals ?? []) output.stdout(`${principal.id} [${principal.type}]${principal.disabledAt ? " (disabled)" : ""} ${principal.name}`);
      return;
    }
    if (sub === "add") {
      const [name, ...flagArgs] = rest;
      const { flags } = parseFlags(flagArgs);
      const response = await request("POST", "/principals", { name, type: flags.type });
      output.stdout(String(response?.principal?.id ?? response?.id));
      return;
    }
    if (sub === "token") {
      const [tokenSub, principalId, ...flagArgs] = rest;
      const { flags } = parseFlags(flagArgs);
      if (tokenSub === "mint") {
        const expiresAt = typeof flags["expires-at"] === "string" ? flags["expires-at"] : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
        const response = await request("POST", `/principals/${requireValue(principalId, "aiqa principal token mint <principal-id>")}/tokens`, { scopes: typeof flags.scopes === "string" ? flags.scopes.split(",").map((scope) => scope.trim()).filter(Boolean) : [], zones: typeof flags.zones === "string" ? flags.zones.split(",").map((zone) => zone.trim()).filter(Boolean) : [], expiresAt });
        output.stdout(`Token ${response.id} minted for ${principalId} -- shown once only, save it now:`);
        output.stdout(String(response.token));
        return;
      }
      if (tokenSub === "revoke") {
        const response = await request("POST", `/tokens/${requireValue(principalId, "aiqa principal token revoke <token-id>")}/revoke`);
        output.stdout(`${response.id} revoked`);
        return;
      }
      if (tokenSub === "list") {
        remoteUnsupported("principal token list");
      }
    }
    remoteUnsupported(`principal ${sub ?? ""}`.trim());
  }
  remoteUnsupported(command);
}
