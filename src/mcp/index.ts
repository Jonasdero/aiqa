import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { API_V1_ROUTES, mapV1Result, type V1RouteDef } from "../server/api-v1";
import type { ApiResult } from "../server/api";
import { withIdempotency } from "../server/idempotency";
import { getDb } from "../core/db";
import { localHumanContext } from "../core/context";
import { similarPreview } from "../commands/similar";
import { createRemoteClient, remoteMaxBodyBytes, RemoteHttpError, type RemoteFetch } from "../core/remote";
import { redactString, redactValue } from "../core/redact";
import { isClosedStatus } from "../core/status";
import { validateArguments, type McpSchema } from "./schema";

export const ALLOWED_TOOL_NAMES = [
  "aiqa_task_create", "aiqa_task_get", "aiqa_task_search", "aiqa_task_claim_next",
  "aiqa_task_similar",
  "aiqa_lease_heartbeat", "aiqa_lease_release", "aiqa_task_comment", "aiqa_evidence_attach",
  "aiqa_verification_record", "aiqa_review_submit", "aiqa_task_transition", "aiqa_task_complete",
  "aiqa_task_links_get", "aiqa_task_link_add",
] as const;

export const FORBIDDEN_TOOL_NAMES = [
  "aiqa_execute_shell", "aiqa_execute_sql", "aiqa_call_url", "aiqa_read_arbitrary_file",
  "aiqa_write_arbitrary_file", "aiqa_run_n8n_workflow",
] as const;

type Property = { type: "string" | "number" | "boolean" };
const objectSchema = (properties: Record<string, Property>, required: string[] = []): McpSchema => ({
  type: "object", properties, required, additionalProperties: false,
});
const stringProperty = { type: "string" } as const;
const numberProperty = { type: "number" } as const;

export type McpTool = { name: string; description: string; inputSchema: McpSchema };

export const MCP_TOOLS: McpTool[] = [
  { name: "aiqa_task_create", description: "Create an AIQA task. A medium/high-similarity open task refuses creation (error lists candidates); retry with dupReuse <id> (comment on it instead), dupRelated <id>, dupNew (distinct work) or noDupCheck (batch).", inputSchema: objectSchema({ type: stringProperty, project: stringProperty, title: stringProperty, description: stringProperty, risk: stringProperty, repo: stringProperty, branch: stringProperty, regressionRequired: { type: "boolean" }, parentId: stringProperty, role: stringProperty, zone: stringProperty, dupReuse: stringProperty, dupRelated: stringProperty, dupNew: { type: "boolean" }, dupDismiss: { type: "boolean" }, noDupCheck: { type: "boolean" } }, ["type", "project", "title", "description"]) },
  { name: "aiqa_task_get", description: "Get an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty }, ["taskId"]) },
  { name: "aiqa_task_search", description: "List/search AIQA tasks. Closed (done/archived) tasks are hidden by default; pass status for an explicit single-status filter or status \"all\" to include closed tasks.", inputSchema: objectSchema({ status: stringProperty, project: stringProperty, cursor: stringProperty, limit: numberProperty }) },
  { name: "aiqa_task_claim_next", description: "Claim the specified next task through the v1 claim endpoint.", inputSchema: objectSchema({ taskId: stringProperty, ttlMs: numberProperty }, ["taskId"]) },
  { name: "aiqa_task_similar", description: "Duplicate preflight (read-only): score candidate title/description against a project's open AND closed tasks with the v2 matcher (closed-inclusive by design - no recency cutoff - so re-filed completed work surfaces; ordinary aiqa new warnings stay open-only). Returns candidates {candidateId, title, status, score, matchedEvidence, suggestedAction}.", inputSchema: objectSchema({ project: stringProperty, title: stringProperty, description: stringProperty, excludeId: stringProperty }, ["project", "title"]) },
  { name: "aiqa_lease_heartbeat", description: "Heartbeat an AIQA lease.", inputSchema: objectSchema({ leaseId: stringProperty, leaseToken: stringProperty, ttlMs: numberProperty }, ["leaseId", "leaseToken"]) },
  { name: "aiqa_lease_release", description: "Release an AIQA lease.", inputSchema: objectSchema({ leaseId: stringProperty, leaseToken: stringProperty }, ["leaseId", "leaseToken"]) },
  { name: "aiqa_task_comment", description: "Comment on an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty, text: stringProperty }, ["taskId", "text"]) },
  { name: "aiqa_evidence_attach", description: "Attach PNG evidence to an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty, png: stringProperty, caption: stringProperty }, ["taskId", "png"]) },
  { name: "aiqa_verification_record", description: "Record an AIQA verification result.", inputSchema: objectSchema({ taskId: stringProperty, command: stringProperty, exitCode: numberProperty, output: stringProperty, commitHash: stringProperty }, ["taskId", "command", "exitCode"]) },
  { name: "aiqa_review_submit", description: "Submit an AIQA review.", inputSchema: objectSchema({ taskId: stringProperty, verdict: stringProperty, findings: stringProperty }, ["taskId", "verdict"]) },
  { name: "aiqa_task_transition", description: "Transition an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty, status: stringProperty, expectedVersion: numberProperty, leaseToken: stringProperty, force: { type: "boolean" } }, ["taskId", "status"]) },
  { name: "aiqa_task_complete", description: "Complete an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty }, ["taskId"]) },
  { name: "aiqa_task_links_get", description: "List links for an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty }, ["taskId"]) },
  { name: "aiqa_task_link_add", description: "Add a link to an AIQA task.", inputSchema: objectSchema({ taskId: stringProperty, system: stringProperty, relation: stringProperty, externalId: stringProperty, url: stringProperty, metadata: stringProperty }, ["taskId", "system", "relation", "externalId"]) },
];

type ToolName = (typeof ALLOWED_TOOL_NAMES)[number];
type Invoke = (name: string, args: Record<string, unknown>, idempotencyKey: string) => Promise<unknown>;
const MAX_INVOCATION_KEYS = 1024;
const MAX_MCP_LINE_BYTES = 1024 * 1024;
const READ_TOOL_NAMES = new Set<ToolName>(["aiqa_task_get", "aiqa_task_search", "aiqa_task_links_get", "aiqa_task_similar"]);

export interface McpBackend { invoke: Invoke; }
export type McpBackendOptions = {
  env?: Record<string, string | undefined>;
  fetchImpl?: RemoteFetch;
  localInvoke?: Invoke;
};

function isMutatingTool(name: string): boolean {
  return !READ_TOOL_NAMES.has(name as ToolName);
}

function pathWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function configuredRepoRoots(env: Record<string, string | undefined>): string[] {
  const configured = env.AIQA_MCP_REPO_ROOTS;
  const roots = configured === undefined ? [process.cwd()] : configured.split(path.delimiter).filter(Boolean);
  return roots.map((root) => {
    try { return fs.realpathSync(root); }
    catch { throw new Error(`AIQA_MCP_REPO_ROOTS contains an unreadable path: ${root}`); }
  });
}

function repoConstraintError(message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status: 400 });
}

function resolveMcpRepo(repo: string, env: Record<string, string | undefined>): string {
  if (repo.split(/[\\/]/).includes("..")) {
    throw repoConstraintError("MCP repo path must stay within an allowed AIQA repository root; '..' traversal is not allowed");
  }
  let resolved: string;
  try { resolved = fs.realpathSync(repo); }
  catch { throw repoConstraintError("MCP repo path must resolve within an allowed AIQA repository root"); }
  if (!configuredRepoRoots(env).some((root) => pathWithinRoot(root, resolved))) {
    throw repoConstraintError("MCP repo path must resolve within an allowed AIQA repository root");
  }
  return resolved;
}

function constrainToolArguments(name: string, args: Record<string, unknown>, env: Record<string, string | undefined>): Record<string, unknown> {
  if (name !== "aiqa_task_create" || typeof args.repo !== "string") return args;
  return { ...args, repo: resolveMcpRepo(args.repo, env) };
}

function pathSegment(value: unknown, label: string): string {
  const segment = String(value ?? "");
  if (segment.includes("/") || segment.includes("\\") || segment.includes("..")) {
    throw Object.assign(new Error(`${label} must be a single path segment`), { status: 400 });
  }
  return encodeURIComponent(segment);
}

// One interpretation of the status argument, shared by BOTH the route query and the boundary
// filter (Oracle defect B): " all " and "all" are the closed-inclusive opt-in everywhere, an
// empty string, a non-string, or absence counts as ABSENT (default-hide at the boundary, no
// status param to the backend), anything else is an explicit status (sent trimmed, never
// filtered here). One helper for both call sites means the two can never disagree again.
function searchStatusMode(status: unknown): "absent" | "all" | "explicit" {
  const trimmed = typeof status === "string" ? status.trim() : "";
  if (trimmed === "") return "absent";
  if (trimmed === "all") return "all";
  return "explicit";
}

const routeFor = (name: ToolName, args: Record<string, unknown>): { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; body?: unknown; contentType?: string } => {
  const taskId = pathSegment(args.taskId, "taskId");
  const leaseId = pathSegment(args.leaseId, "leaseId");
  switch (name) {
    case "aiqa_task_create": return { method: "POST", path: "/tasks", body: redactValue(args) };
    // AIQA-0136: preflight has no v1 REST endpoint; remote servers that ship it accept POST
    // /tasks/similar. The local backend short-circuits this tool in-process (see invokeLocal).
    case "aiqa_task_similar": return { method: "POST", path: "/tasks/similar", body: redactValue(args) };
    case "aiqa_task_get": return { method: "GET", path: `/tasks/${taskId}` };
    case "aiqa_task_search": {
      const query = new URLSearchParams();
      for (const key of ["status", "project", "cursor", "limit"]) {
        // AIQA-0132 opt-in sentinel: "all" (any surrounding whitespace, via searchStatusMode —
        // case-sensitive lowercase) asks the underlying listing for every status (including
        // closed). Absent/empty status sends no
        // param at all (Muse P2); an explicit status is sent trimmed (Oracle defect B: routing
        // and boundary filtering now derive from the SAME normalized decision).
        if (key === "status") {
          if (searchStatusMode(args.status) !== "explicit") continue;
          query.set(key, String(args.status).trim());
        } else if (args[key] !== undefined) {
          query.set(key, String(args[key]));
        }
      }
      return { method: "GET", path: `/tasks${query.size ? `?${query}` : ""}` };
    }
    case "aiqa_task_claim_next": return { method: "POST", path: `/tasks/${taskId}/claim`, body: { ...(args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs }) } };
    case "aiqa_lease_heartbeat": return { method: "POST", path: `/leases/${leaseId}/heartbeat`, body: { leaseToken: args.leaseToken, ...(args.ttlMs === undefined ? {} : { ttlMs: args.ttlMs }) } };
    case "aiqa_lease_release": return { method: "POST", path: `/leases/${leaseId}/release`, body: { leaseToken: args.leaseToken } };
    case "aiqa_task_comment": return { method: "POST", path: `/tasks/${taskId}/comments`, body: { text: redactString(String(args.text ?? "")) } };
    case "aiqa_evidence_attach": return { method: "POST", path: `/tasks/${taskId}/evidence${args.caption === undefined ? "" : `?caption=${encodeURIComponent(redactString(String(args.caption)))}`}`, body: Buffer.from(String(args.png), "base64"), contentType: "image/png" };
    case "aiqa_verification_record": return { method: "POST", path: `/tasks/${taskId}/verifications`, body: { command: redactString(String(args.command ?? "")), exitCode: args.exitCode, ...(args.output === undefined ? {} : { output: redactString(String(args.output)) }), ...(args.commitHash === undefined ? {} : { commitHash: args.commitHash }) } };
    case "aiqa_review_submit": return { method: "POST", path: `/tasks/${taskId}/reviews`, body: { verdict: args.verdict, ...(args.findings === undefined ? {} : { findings: redactString(String(args.findings)) }) } };
    case "aiqa_task_transition": return { method: "POST", path: `/tasks/${taskId}/transition`, body: { status: args.status, ...(args.expectedVersion === undefined ? {} : { expectedVersion: args.expectedVersion }), ...(args.leaseToken === undefined ? {} : { leaseToken: args.leaseToken }), ...(args.force === undefined ? {} : { force: args.force }) } };
    case "aiqa_task_complete": return { method: "POST", path: `/tasks/${taskId}/complete`, body: {} };
    case "aiqa_task_links_get": return { method: "GET", path: `/tasks/${taskId}/links` };
    case "aiqa_task_link_add": return { method: "POST", path: `/tasks/${taskId}/links`, body: redactValue({ system: args.system, relation: args.relation, externalId: args.externalId, ...(args.url === undefined ? {} : { url: args.url }), ...(args.metadata === undefined ? {} : { metadata: args.metadata }) }, { preserveTopLevelKeys: ["externalId"] }) };
  }
};

// AIQA-0132: the MCP read surface mirrors the CLI's default-hide — a task listing without an
// explicit status omits done/archived. The underlying v1 GET /tasks endpoint (api-v1.ts) is
// intentionally untouched — out of scope on AIQA-0132 — so closed tasks are filtered HERE, at the
// MCP boundary, in both the local and remote backend paths (both return the same JSON shape).
// Pass-through for any result that doesn't carry a `tasks` array (errors, fake-backend shapes).
// Muse P1: filtering one already-paginated backend PAGE hands consumers short or empty pages
// with a non-null cursor. collectOpenTasks() instead fetches ahead across backend pages until the
// caller's limit is filled or the listing ends, so a returned page is never short by construction
// (over-full at most: a page boundary is never cut mid-page — cutting there would strand open
// tasks between the slice and the emitted cursor).
const MCP_SEARCH_MAX_PAGES = 25;

type SearchPage = { tasks?: unknown } & Record<string, unknown>;

// A malformed entry (missing/non-string status) is kept, not dropped: the boundary filters what it
// can PROVE is closed, and silently dropping unclassifiable entries would hide data.
function isOpenTaskEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return true;
  const status = (entry as { status?: unknown }).status;
  return typeof status !== "string" || !isClosedStatus(status);
}

async function collectOpenTasks(
  backend: McpBackend,
  name: string,
  args: Record<string, unknown>,
  idempotencyKey: string,
  firstPage: unknown
): Promise<unknown> {
  const open: unknown[] = [];
  let page: unknown = firstPage;
  let lastGoodShape: SearchPage | undefined;
  // Target open-task count: an explicit limit fills exactly. With NO limit, the target is one RAW
  // backend page's worth of open tasks (Oracle finding 1): a mixed first page (1 open + N closed)
  // must not return single-task under-filled while open work remains behind the cursor — the
  // target comes from the page SIZE, not the post-filter open count. Minimum 1, so an all-closed
  // window never yields an empty out when open work exists.
  let target = typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0 ? args.limit : 0;
  for (let fetched = 0; fetched < MCP_SEARCH_MAX_PAGES; fetched++) {
    if (!page || typeof page !== "object" || !Array.isArray((page as SearchPage).tasks)) return page;
    lastGoodShape = page as SearchPage;
    const rawTasks = (page as SearchPage).tasks as unknown[];
    const pageOpen = rawTasks.filter(isOpenTaskEntry);
    open.push(...pageOpen);
    if (target <= 0) target = Math.max(1, rawTasks.length);
    const cursor = (page as SearchPage).nextCursor;
    if (typeof cursor !== "string" || open.length >= target) {
      return { ...lastGoodShape, tasks: open, nextCursor: cursor };
    }
    // Cap check BEFORE the next fetch (Oracle defect A): at most MCP_SEARCH_MAX_PAGES backend
    // requests per default search (the caller's original invoke included), never a 26th request
    // whose failure could swallow the already-collected pages.
    if (fetched + 1 >= MCP_SEARCH_MAX_PAGES) break;
    page = await backend.invoke(name, { ...args, cursor }, idempotencyKey);
  }
  // Page cap hit: emit everything collected so far with the last consumed page's cursor — paging
  // on from it starts at the first unconsumed backend page, so progress is guaranteed, just chunked.
  return { ...(lastGoodShape as SearchPage), tasks: open, nextCursor: (lastGoodShape as SearchPage).nextCursor };
}

function matchLocalRoute(pathname: string, method: string): { route?: V1RouteDef; params?: string[] } {
  for (const candidate of API_V1_ROUTES) {
    const match = candidate.pattern.exec(pathname);
    if (match && candidate.method === method) return { route: candidate, params: match.slice(1) };
  }
  return {};
}

function routeForLocal(name: ToolName, args: Record<string, unknown>): { route: V1RouteDef; params: string[]; url: URL; body: string | Uint8Array | undefined } {
  const request = routeFor(name, args);
  const url = new URL(`http://mcp.local/api/v1${request.path}`);
  const body = request.body instanceof Uint8Array ? request.body : request.body === undefined ? undefined : JSON.stringify(request.body);
  const match = matchLocalRoute(url.pathname, request.method);
  if (!match.route || !match.params) throw new Error(`MCP route not found for ${name}`);
  return { route: match.route, params: match.params, url, body };
}

type LocalApiError = Error & { status: number; requestId?: string };

function localResultPayload(result: ApiResult, fallbackRequestId: string): unknown {
  if (result.status < 400) return result.json ?? {};
  const body = result.json && typeof result.json === "object" ? result.json as Record<string, unknown> : {};
  const error = new Error(typeof body.error === "string" ? body.error : `AIQA request failed (${result.status})`) as LocalApiError;
  error.status = result.status;
  error.requestId = typeof body.requestId === "string" ? body.requestId : fallbackRequestId;
  throw error;
}

export async function invokeLocal(name: string, args: Record<string, unknown>, idempotencyKey: string): Promise<unknown> {
  const route = routeForLocal(name as ToolName, args);
  const headers = new Headers();
  if (isMutatingTool(name)) headers.set("Idempotency-Key", idempotencyKey);
  if (route.body !== undefined) headers.set("Content-Type", route.body instanceof Uint8Array ? "image/png" : "application/json");
  const req = new Request(route.url, { method: route.route.method, headers, body: route.body instanceof Uint8Array ? route.body as unknown as BodyInit : route.body });
  const context = { ...localHumanContext(), idempotencyKey };
  const result = await withIdempotency(getDb(), context, route.route.name, route.route.idempotency, req, route.url, () => route.route.handler(route.params, { req, url: route.url, requestContext: context }));
  return localResultPayload(mapV1Result(result, context), context.requestId);
}

// AIQA-0136: MCP-preflight mirror. The CLI's `aiqa similar` is a pure read over the store, but
// there is no v1 REST route for it, so the LOCAL backend computes it in-process (same DB, same
// localHumanContext the other local routes run under) instead of failing a nonexistent route.
// The REMOTE path sends POST /tasks/similar to servers that implement it.
function similarToolResultLocal(args: Record<string, unknown>): unknown {
  const project = typeof args.project === "string" ? args.project : "";
  const title = typeof args.title === "string" ? args.title : "";
  const description = typeof args.description === "string" ? args.description : "";
  if (!project.trim() || !title.trim()) {
    throw Object.assign(new Error("project and title are required"), { status: 400 });
  }
  const excludeId = typeof args.excludeId === "string" ? args.excludeId : undefined;
  return similarPreview(project, title, description, { excludeId });
}

// AIQA-0136: callers that create WITHOUT a preflight still deserve the signal. The local task
// creation response gains `possibleDuplicates` — the same candidate shape, capped
// (POSSIBLE_DUPLICATES_CAP) — computed right after the id is allocated. Deliberately advisory and
// response-local: nothing is persisted on the ticket (no stale hints as fields), and callers that
// already preflight via aiqa_task_similar can ignore it.
export const POSSIBLE_DUPLICATES_CAP = 3;

function withPossibleDuplicates(created: unknown, args: Record<string, unknown>): unknown {
  const id = (created && typeof created === "object" && "id" in created) ? String((created as { id: unknown }).id) : null;
  const project = typeof args.project === "string" ? args.project : "";
  const title = typeof args.title === "string" ? args.title : "";
  const description = typeof args.description === "string" ? args.description : "";
  if (!id || !project.trim() || !title.trim()) return created;
  const preview = similarPreview(project, title, description, { excludeId: id, limit: POSSIBLE_DUPLICATES_CAP });
  return { ...(created as Record<string, unknown>), possibleDuplicates: preview.candidates };
}

async function invokeLocalInvoke(name: string, args: Record<string, unknown>, idempotencyKey: string): Promise<unknown> {
  if (name === "aiqa_task_similar") return similarToolResultLocal(args);
  if (name === "aiqa_task_create" && !process.env.AIQA_URL) {
    const result = await invokeLocal(name, args, idempotencyKey);
    return withPossibleDuplicates(result, args);
  }
  return invokeLocal(name, args, idempotencyKey);
}

export function createMcpBackend(options: McpBackendOptions = {}): McpBackend {
  const env = options.env ?? process.env;
  if (!env.AIQA_URL) return { invoke: options.localInvoke ?? invokeLocalInvoke };
  return {
    invoke: async (name, args, idempotencyKey) => {
      const request = routeFor(name as ToolName, args);
      const client = createRemoteClient({ env, fetchImpl: options.fetchImpl, idempotencyKey });
      return client.request(request.method, request.path, request.body, request.contentType);
    },
  };
}

function toolByName(name: string): McpTool | undefined { return MCP_TOOLS.find((tool) => tool.name === name); }

export type McpServerOptions = { backend?: McpBackend; requestId?: () => string; secrets?: string[]; env?: Record<string, string | undefined> };

function configuredSecrets(env: Record<string, string | undefined>): string[] {
  const values = [env.AIQA_TOKEN];
  const tokenFile = env.AIQA_TOKEN_FILE;
  if (tokenFile) {
    try { values.push(fs.readFileSync(tokenFile, "utf8").trim()); } catch { /* unavailable token file is handled by remote client */ }
  }
  return values.filter((value): value is string => Boolean(value));
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function secretArgumentValues(value: unknown, key = ""): string[] {
  if (typeof value === "string") return /token|secret|password|authorization|credential|api[-_]?key/i.test(key) && value ? [value] : [];
  if (Array.isArray(value)) return value.flatMap((item) => secretArgumentValues(item, key));
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([childKey, child]) => secretArgumentValues(child, childKey));
  }
  return [];
}

function resultText(value: unknown, maxBytes: number): { text: string; oversized: boolean } {
  const text = JSON.stringify(value) ?? "null";
  if (new TextEncoder().encode(text).byteLength <= maxBytes) return { text, oversized: false };
  const error = `AIQA tool result exceeds ${maxBytes} bytes`;
  return { text: new TextDecoder().decode(new TextEncoder().encode(error).slice(0, maxBytes)), oversized: true };
}

type JsonRpcMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: { name?: unknown; arguments?: unknown };
};
type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: unknown;
  error: { code: number; message: string };
  result: { content: Array<{ type: string; text: string }>; isError?: boolean; [key: string]: unknown };
};

function asJsonRpcResponse(value: Record<string, unknown>): JsonRpcResponse {
  return value as JsonRpcResponse;
}

export function createMcpServer(options: McpServerOptions = {}) {
  const env = options.env ?? process.env;
  const backend = options.backend ?? createMcpBackend({ env });
  const requestId = options.requestId ?? crypto.randomUUID;
  const secrets = [...new Set([...configuredSecrets(env), ...(options.secrets ?? [])].filter(Boolean))];
  const maxResponseBytes = remoteMaxBodyBytes(env);
  const redact = (message: string, extraSecrets: readonly string[] = []) => redactString(message, [...new Set([...secrets, ...extraSecrets])]);
  const invocationKeys = new Map<string, string>();

  function rememberInvocationKey(invocationId: string, idempotencyKey: string): void {
    if (invocationKeys.size >= MAX_INVOCATION_KEYS && !invocationKeys.has(invocationId)) {
      const oldest = invocationKeys.keys().next().value;
      if (oldest !== undefined) invocationKeys.delete(oldest);
    }
    invocationKeys.set(invocationId, idempotencyKey);
  }

  async function handle(input: string): Promise<JsonRpcResponse> {
    let message: JsonRpcMessage;
    try { message = JSON.parse(input) as JsonRpcMessage; } catch { return asJsonRpcResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }); }
    if (message?.jsonrpc !== "2.0" || (typeof message.method !== "string" && message.method !== "notifications/initialized")) return asJsonRpcResponse({ jsonrpc: "2.0", id: message?.id ?? null, error: { code: -32600, message: "Invalid Request" } });
    if (message.method === "notifications/initialized") return null as unknown as JsonRpcResponse;
    if (message.method === "initialize") return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "aiqa", version: "0.1.0" } } });
    if (message.method === "ping") return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, result: {} });
    if (message.method === "tools/list") return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, result: { tools: MCP_TOOLS } });
    if (message.method !== "tools/call") return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } });
    const name = message.params?.name;
    const tool = typeof name === "string" ? toolByName(name) : undefined;
    if (typeof name !== "string" || !tool) return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: "Unknown tool" } });
    let args: Record<string, unknown>;
    try {
      args = validateArguments(tool.inputSchema, message.params?.arguments);
    } catch (error) {
      const argumentSecrets = secretArgumentValues(message.params?.arguments);
      return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: redact(error instanceof Error ? error.message : "Invalid tool arguments", argumentSecrets) } });
    }
    try {
      args = constrainToolArguments(name, args, env);
      const mutating = isMutatingTool(name);
      const invocationId = stableJson([message.id, name, args]);
      const idempotencyKey = mutating
        ? invocationKeys.get(invocationId) ?? crypto.randomUUID()
        : "";
      if (mutating) rememberInvocationKey(invocationId, idempotencyKey);
      const result = await backend.invoke(name, args, idempotencyKey);
      // AIQA-0132 default-hide at the boundary: no explicit status ("all" being the closed-inclusive
      // sentinel, in any surrounding whitespace) → done/archived are filtered out, with fetch-ahead page
      // collection (see above). searchStatusMode is the SAME decision the route query used, so
      // routing and filtering cannot disagree.
      const finalResult = name === "aiqa_task_search" && searchStatusMode(args.status) === "absent"
        ? await collectOpenTasks(backend, name, args, idempotencyKey, result)
        : result;
      const argumentSecrets = secretArgumentValues(args);
      const serialized = resultText(redactValue(finalResult, {
        literalSecrets: [...secrets, ...argumentSecrets],
        secretKeyAction: "omit",
        allowTopLevelKeys: name === "aiqa_task_claim_next" ? ["leaseToken"] : [],
      }), maxResponseBytes);
      return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, result: { isError: serialized.oversized, content: [{ type: "text", text: serialized.text }] } });
    } catch (error) {
      const argumentSecrets = secretArgumentValues(args);
      const status = error instanceof RemoteHttpError ? error.status : typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
      const errorRequestId = typeof (error as { requestId?: unknown })?.requestId === "string" ? (error as { requestId: string }).requestId : requestId();
      const messageText = status >= 500 ? `AIQA request failed (requestId=${errorRequestId})` : error instanceof Error ? error.message : "AIQA request failed";
      return asJsonRpcResponse({ jsonrpc: "2.0", id: message.id, result: { isError: true, content: [{ type: "text", text: redact(messageText, argumentSecrets) }] } });
    }
  }

  return { handle };
}

export async function runMcpStdio(server = createMcpServer()): Promise<void> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let discardingOversized = false;
  const writeResponse = async (response: JsonRpcResponse | null): Promise<void> => {
    if (response !== null) await Bun.write(Bun.stdout, `${JSON.stringify(response)}\n`);
  };
  const writeOversizedError = async (): Promise<void> => {
    await writeResponse(asJsonRpcResponse({
      jsonrpc: "2.0", id: null,
      result: { isError: true, content: [{ type: "text", text: "MCP input line exceeds 1048576 bytes" }] },
    }));
  };
  const consume = async (decoded: string): Promise<void> => {
    while (decoded.length > 0) {
      if (discardingOversized) {
        const newline = decoded.indexOf("\n");
        if (newline < 0) return;
        decoded = decoded.slice(newline + 1);
        discardingOversized = false;
      }
      const newline = decoded.indexOf("\n");
      if (newline < 0) {
        if (encoder.encode(pending).byteLength + encoder.encode(decoded).byteLength > MAX_MCP_LINE_BYTES) {
          pending = "";
          discardingOversized = true;
          await writeOversizedError();
        } else {
          pending += decoded;
        }
        return;
      }
      const line = pending + decoded.slice(0, newline);
      pending = "";
      if (encoder.encode(line).byteLength > MAX_MCP_LINE_BYTES) {
        await writeOversizedError();
      } else if (line.trim()) {
        await writeResponse(await server.handle(line));
      }
      decoded = decoded.slice(newline + 1);
    }
  };
  for await (const chunk of Bun.stdin.stream()) {
    await consume(decoder.decode(chunk, { stream: true }));
  }
}
