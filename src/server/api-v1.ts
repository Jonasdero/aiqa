import type { ApiResult } from "./api";
import { getTask, postMove } from "./api";
import {
  AuthorizationError,
  isScope,
  isValidZone,
  requireScope,
  requireZone,
  type RequestContext,
  type PrincipalType,
  type Scope,
} from "../core/context";
import { getDb } from "../core/db";
import {
  abandonLease,
  claimTaskLease,
  forceReleaseLease,
  heartbeatLease,
  LeaseHeldError,
  LeaseInvalidError,
  LeaseNotOwnedError,
  releaseLease,
  type TaskLease,
} from "../core/leases";
import { withMutationLock } from "../core/lock";
import {
  addRelated,
  createTask,
  createVerificationRun,
  loadTask,
  restoreOwnedSection,
  requireTaskId,
  taskZoneOrNull,
  updateTask,
  VersionConflictError,
} from "../core/store";
import { annotateReviewCurrency, listReviews, submitReview, type ReviewRecord } from "../core/reviews";
import { addTaskLink, DuplicateTaskLinkError, listTaskLinks, removeTaskLink, type TaskLink } from "../core/task-links";
import { buildTaskBody, DEFAULT_PRIORITY, isValidRisk, isValidTaskKind, nowIso, RISK_LEVELS, TASK_ID_PATTERN, type TaskData, type TaskType } from "../core/task";
import { runComment } from "../commands/comment";
import { dupFlagsFromBody, resolveDupIntake } from "../commands/new";
import { DuplicateIntakeError } from "../commands/similar";
import { runDone } from "../commands/done";
import { createPrincipal, listPrincipals, mintToken, revokeToken } from "../core/principals";
import { autoCommit } from "../core/git";
import { assertNoMarkdownInjection, assertSingleLine } from "../core/frontmatter";
import { attachEvidencePng } from "../commands/attach";
import { listEvidence } from "../core/evidence";
import { redactString, redactValue } from "../core/redact";
import type { AuthKind } from "./security";

// Phase 5 (docs/architecture/agent-work-ledger-plan.md Section 4): first cut of the trust-zone-3
// `/api/v1` surface -- a new API_V1_ROUTES table PARALLEL to server.ts's legacy API_ROUTES, not a
// rewrite of the dispatch mechanism. Every v1 route declares its own `requiredScope`, checked by
// server.ts's dispatcher (via requireScope()) right before the handler runs -- mirroring the same
// per-route scope enforcement server.ts's legacy /api/* surface now has (see the plan's accepted
// B1 risk, which is scoped to the remaining last-write-wins CAS gap, not missing scope checks).
// Phase 13 completes the original versioned remote surface additively; the earlier whoami/read/move
// routes remain in this table unchanged.

export type V1RouteMethod = "GET" | "POST" | "PATCH" | "DELETE";

export interface V1RouteContext {
  req: Request;
  url: URL;
  requestContext: RequestContext;
}

// Phase 7 (docs/architecture/agent-work-ledger-plan.md Section 9): idempotent mutation handling.
export type IdempotencyMode = "required" | "optional" | "off";

export interface V1RouteDef {
  method: V1RouteMethod;
  pattern: RegExp;
  // null only for whoami, which needs no specific scope beyond "is authenticated" -- every other
  // route MUST declare a real Scope here, checked by server.ts before the handler ever runs.
  requiredScope: Scope | null;
  // Stable operation identifier used as the idempotency_records.operation key (Phase 7) --
  // NEVER rename casually: renaming orphans any in-flight idempotency keys recorded against the
  // old name (a retry using the old name's cached row would never be found).
  name: string;
  // Every route must state this explicitly -- no implicit default. "off" for high-frequency/
  // read-only routes with no idempotency benefit; "required"/"optional" per route below.
  idempotency: IdempotencyMode;
  handler: (params: string[], ctx: V1RouteContext) => Promise<ApiResult> | ApiResult;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function parseJsonBody(req: Request, invalidBodyError = "JSON body must be an object"): Promise<{ ok: true; body: any } | { ok: false; result: ApiResult }> {
  if (req.headers.get("content-length") === "0") return { ok: true, body: {} };
  try {
    const body = await req.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return { ok: false, result: { status: 400, json: { error: invalidBodyError } } };
    }
    return { ok: true, body };
  } catch {
    return { ok: false, result: { status: 400, json: { error: "Invalid JSON body" } } };
  }
}

export type V1ErrorContext = Pick<RequestContext, "requestId">;

const EXACT_CLIENT_ERRORS = new Set<string>([
  "Invalid JSON body", "JSON body must be an object", "Comment text is required",
  "reason is required", "leaseToken is required", "system, relation, and externalId are required strings",
  "url must be a string", "metadata must be a JSON string", "name is required", "project is required",
  "title is required", "description is required", "type must be one of: human, agent, service",
  "type must be a valid task kind", "zone must be a valid zone", "priority must be a safe integer",
  "Use the parent endpoint to change hierarchy",
  "command is required", "exitCode must be an integer", "scopes must be an array of known scopes",
  "zones must be an array of strings", "zones must not be empty", "zones must not contain an empty string",
  "expiresAt is required", "parentId is required (a task id, or null to clear the parent)",
  "parentId must be a non-empty string, or null to clear the parent", "Not a valid PNG image",
  "Idempotency-Key header is required", "Idempotency-Key header is malformed",
  "status changes are not allowed via PATCH; use /transition or /complete",
  `risk must be one of: ${RISK_LEVELS.join(", ")}`, "regression_required must be true or false",
  "project cannot be changed via PATCH; use `aiqa mv <id> --project <name>`",
] as const);

const CLIENT_ERROR_PATTERNS = [
  /^cannot determine authenticated implementer of [A-Z0-9-]+; record a new implementation attempt$/,
  /^Task not found: [A-Z0-9-]+$/,
  /^Project not found: [^\n]+$/,
  /^Principal not found: [A-Z0-9-]+$/,
  /^Token not found: [A-Z0-9-]+$/,
  /^Task link not found: [^\n]+$/,
  /^Invalid task id: [^\n]+$/,
  /^verdict must be one of: approved, changes_requested, rejected$/,
  /^request body must not include "(?:reviewedCommit|reviewedDiffHash|reviewed_commit|reviewed_diff_hash)"$/,
  /^(?:repo|branch|commit|pr|linear_id|github_issue) must be a string$/,
  /^(?:repo|branch|commit|pr|linear_id|github_issue|project|title) cannot contain multiple lines$/,
  /^Invalid status (?:for|in) [A-Z0-9-]+: [a-z_]+$/,
  /^limit must be a positive integer$/,
  /^cursor must be (?:a monotonic sequence number|a safe sequence number)$/,
  /^order must be asc or desc$/,
  /^Unknown scope: [a-z:]+$/,
  /^Unknown zone: "[^"\n]+"\. Must be "\*" or one of: [a-z0-9,-]+$/,
  /^expiresAt must be (?:a valid ISO-8601 timestamp|in the future)$/,
  /^expiresAt exceeds the 30-day maximum token lifetime$/,
  /^system must be a slug matching \/\^\[a-z0-9\]\+\(-\[a-z0-9\]\+\)\*\$\/$/,
  /^relation must be a slug matching \/\^\[a-z0-9\]\+\(-\[a-z0-9\]\+\)\*\$\/$/,
  /^(?:external_id|metadata|url) exceeds the \d+ character limit$/,
  /^externalId must not be empty$/,
  /^metadata must be valid JSON$/,
  /^Parent task [A-Z0-9-]+ (?:does not exist|must have role "epic" \(found [^\n]+\)|is already done; cannot assign it new children \(move it off done first\)|already has a parent and cannot receive further nesting)$/,
  /^Task [A-Z0-9-]+ already has children and cannot itself be assigned a parent$/,
  /^Principal "[^"]+" already exists$/,
  /^Principal [A-Z0-9-]+ is disabled$/,
  /^No project profile found for: [^\n]+$/,
  /^Cannot mark [A-Z0-9-]+ done:\n-/,
  /^findings are required for verdict "(?:approved|changes_requested|rejected)"$/,
  /^cannot submit a review without an identity: set AIQA_ACTOR \(or authenticate a principal token\)$/,
  /^cannot resolve [A-Z0-9-]+'s repo to record what was reviewed$/,
  /^the implementer of [A-Z0-9-]+ \("[^"]+"\) cannot review their own work$/,
] as const;

function isExpectedClientError(message: string): boolean {
  return EXACT_CLIENT_ERRORS.has(message) || CLIENT_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

function restoreExternalIds(original: unknown, redacted: unknown): unknown {
  if (Array.isArray(original) && Array.isArray(redacted)) return redacted.map((item, index) => restoreExternalIds(original[index], item));
  if (original === null || typeof original !== "object" || Array.isArray(original) || redacted === null || typeof redacted !== "object" || Array.isArray(redacted)) return redacted;
  const result = { ...(redacted as Record<string, unknown>) };
  const source = original as Record<string, unknown>;
  if (typeof source.externalId === "string") result.externalId = source.externalId;
  for (const key of Object.keys(source)) if (key in result) result[key] = restoreExternalIds(source[key], result[key]);
  return result;
}

function redactApiResult(result: ApiResult): ApiResult {
  if (result.json === undefined) return result;
  return { ...result, json: restoreExternalIds(result.json, redactValue(result.json, { keyAware: false })) };
}

/** One v1 error boundary: typed domain errors stay actionable; unknown failures become safe 500s. */
export function mapV1Error(err: unknown, ctx: V1ErrorContext): ApiResult {
  if (err instanceof LeaseHeldError) {
    return redactApiResult({ status: 409, json: { error: err.message, code: err.code, taskId: err.taskId, leaseId: err.leaseId, expiresAt: err.expiresAt } });
  }
  if (err instanceof LeaseNotOwnedError) {
    return redactApiResult({ status: 403, json: { error: err.message, code: err.code, leaseId: err.leaseId } });
  }
  if (err instanceof LeaseInvalidError) {
    const status = err.code === "lease_not_found" ? 404 : 409;
    return redactApiResult({ status, json: { error: err.message, code: err.code, leaseId: err.leaseId } });
  }
  if (err instanceof VersionConflictError) {
    return redactApiResult({
      status: 409,
      json: { error: err.message, code: err.code, taskId: err.taskId, expectedVersion: err.expectedVersion, actualVersion: err.actualVersion },
    });
  }
  if (err instanceof AuthorizationError) {
    return redactApiResult({ status: 403, json: { error: err.message, code: err.code } });
  }
  if (err instanceof DuplicateIntakeError) {
    return redactApiResult({ status: 409, json: { error: err.message, code: err.code, candidates: err.candidates } });
  }
  const message = err instanceof Error ? err.message : String(err);
  if (err instanceof DuplicateTaskLinkError) return redactApiResult({ status: 409, json: { error: message, code: "duplicate_task_link" } });
  if (/^Task link not found:/.test(message)) return redactApiResult({ status: 404, json: { error: message } });
  if (/^(?:Task|Project|Principal|Token) not found:/.test(message)) return redactApiResult({ status: 404, json: { error: message } });
  if (isExpectedClientError(message)) return { status: 400, json: { error: redactString(message) } };
  const stack = err instanceof Error ? err.stack : undefined;
  console.error(`[aiqa] v1 internal error requestId=${ctx.requestId}`, redactValue({ message, stack }));
  return { status: 500, json: { error: "Internal error", code: "internal", requestId: ctx.requestId } };
}

export function mapV1Result(result: ApiResult, ctx: V1ErrorContext): ApiResult {
  const redacted = redactApiResult(result);
  if (result.status !== 400 || !result.json || typeof result.json !== "object") return redacted;
  const message = "error" in result.json && typeof result.json.error === "string" ? result.json.error : null;
  if (!message) return redacted;
  return isExpectedClientError(message) ? redacted : mapV1Error(new Error(message), ctx);
}

const mapLeaseError = mapV1Error;
const mapReviewError = mapV1Error;
const mapTaskLinkError = mapV1Error;

function taskLinkJson(link: TaskLink) {
  return {
    id: link.id,
    taskId: link.taskId,
    system: link.system,
    relation: link.relation,
    externalId: link.externalId,
    url: link.url,
    metadata: link.metadata,
    createdAt: link.createdAt,
  };
}

function reviewJson(review: ReviewRecord, current?: boolean) {
  return {
    id: review.id,
    taskId: review.taskId,
    reviewerPrincipalId: review.reviewerPrincipalId,
    reviewerActor: review.reviewerActor,
    reviewedCommit: review.reviewedCommit,
    reviewedDiffHash: review.reviewedDiffHash,
    verdict: review.verdict,
    findings: review.findings,
    createdAt: review.createdAt,
    ...(current !== undefined ? { current } : {}),
  };
}

// Client-supplied reviewed-state fields are rejected outright (400) -- this handler never READS
// any of these keys from the body regardless (see submitReview, src/core/reviews.ts, which always
// derives reviewed_commit/reviewed_diff_hash itself via currentReviewedState()), so this check is
// a loud-failure/DX control, not itself the security boundary: the real guarantee is that nothing
// in the code path ever consults a client-supplied value for what was reviewed.
const FORBIDDEN_REVIEW_BODY_KEYS = ["reviewedCommit", "reviewedDiffHash", "reviewed_commit", "reviewed_diff_hash"];

function leaseJson(lease: TaskLease) {
  // Never rawToken/hash here -- this is the read-back shape shared by every lease route's success
  // response (except claim's, which additionally includes the one-time rawToken).
  return {
    leaseId: lease.id,
    taskId: lease.taskId,
    principalId: lease.principalId,
    acquiredAt: lease.acquiredAt,
    heartbeatAt: lease.heartbeatAt,
    expiresAt: lease.expiresAt,
    releasedAt: lease.releasedAt,
    versionAtClaim: lease.versionAtClaim,
  };
}

const PAGE_SIZE_CAP = 100;

function pageSize(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (raw === null) return 50;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) throw new Error("limit must be a positive integer");
  return Math.min(parsed, PAGE_SIZE_CAP);
}

function decodeCursor(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  if (!/^\d+$/.test(raw)) throw new Error("cursor must be a monotonic sequence number");
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) throw new Error("cursor must be a safe sequence number");
  return parsed;
}

function notFound(taskId: string): ApiResult {
  return { status: 404, json: { error: `Task not found: ${taskId}` } };
}

export function checkTaskZone(taskId: string, ctx: RequestContext, hideForbidden = true): ApiResult | null {
  if (!TASK_ID_PATTERN.test(taskId)) return { status: 400, json: { error: `Invalid task id: ${taskId}` } };
  const zone = taskZoneOrNull(getDb(), taskId);
  if (zone === null) return notFound(taskId);
  try {
    requireZone(ctx, zone);
    return null;
  } catch (err) {
    return hideForbidden ? notFound(taskId) : mapV1Error(err, ctx);
  }
}

function checkLeaseZone(leaseId: string, ctx: RequestContext): ApiResult | null {
  const row = getDb().query(
    "SELECT l.task_id, t.zone FROM task_leases l JOIN tasks t ON t.id = l.task_id WHERE l.id = ?"
  ).get(leaseId) as { task_id: string; zone: string } | null;
  if (!row) return { status: 404, json: { error: `Lease ${leaseId} not found` } };
  try {
    requireZone(ctx, row.zone);
  } catch (err) {
    if (err instanceof AuthorizationError && err.code === "forbidden_zone") {
      return { status: 404, json: { error: `Lease ${leaseId} not found` } };
    }
    throw err;
  }
  return null;
}

export function checkProjectZone(project: string, ctx: RequestContext): ApiResult | null {
  const db = getDb();
  const rows = db.query("SELECT id FROM tasks WHERE project = ?").all(project) as Array<{ id: string }>;
  const profile = db.query("SELECT 1 FROM project_profiles WHERE project = ?").get(project);
  if (rows.length === 0 && profile === null) return { status: 404, json: { error: `Project not found: ${project}` } };
  for (const row of rows) {
    if (checkTaskZone(row.id, ctx) !== null) return { status: 404, json: { error: `Project not found: ${project}` } };
  }
  return null;
}

// Resolve a legacy-alias task id to the canonical id once, at the route boundary, so zone auth and
// every domain function (leases, reviews, verifications, links, moves) key on the same id.
export function canonicalizeV1Params(route: V1RouteDef, params: string[]): string[] {
  if (params.length === 0 || !/\/tasks\/:id(?:\/|$)/.test(route.name)) return params;
  return [requireTaskId(params[0]), ...params.slice(1)];
}

// One definition of the create-time zone ("zone": null and an absent zone both mean "local"), shared
// by the pre-replay authorization and the handler so they can never disagree.
function createZoneOf(body: Record<string, unknown>): unknown {
  return body.zone ?? "local";
}

// Runs BEFORE an idempotent replay is returned, so a cached result is never served to a caller whose
// current token lacks the zone entitlement the original request needed.
export function authorizeV1Route(route: V1RouteDef, params: string[], ctx: RequestContext, bodyText = ""): ApiResult | null {
  if (route.name === "POST /api/v1/tasks") {
    let body: unknown;
    try { body = JSON.parse(bodyText); } catch { return null; } // malformed body: the handler owns the 400
    if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
    const zone = createZoneOf(body as Record<string, unknown>);
    const { parentId } = body as { parentId?: unknown };
    if (typeof zone === "string" && isValidZone(zone)) {
      try { requireZone(ctx, zone); } catch (err) { return mapV1Error(err, ctx); }
    }
    const dupTargets = [(body as { dupReuse?: unknown }).dupReuse, (body as { dupRelated?: unknown }).dupRelated];
    if (dupTargets.some((t) => typeof t === "string")) {
      try { requireScope(ctx, "task:update"); } catch (err) { return mapV1Error(err, ctx); }
    }
    for (const target of [parentId, ...dupTargets]) {
      if (typeof target === "string") { const denied = checkTaskZone(target, ctx); if (denied) return denied; }
    }
    return null;
  }
  if (/\/tasks\/:id(?:\/|$)/.test(route.name)) return checkTaskZone(params[0] ?? "", ctx);
  if (/\/leases\/:id(?:\/|$)/.test(route.name)) return checkLeaseZone(params[0] ?? "", ctx);
  return null;
}

function taskJson(row: Record<string, unknown>, ctx: RequestContext): Record<string, unknown> {
  const data = {
    id: row.id,
    type: row.type,
    project: row.project,
    status: row.status,
    risk: row.risk,
    priority: row.priority,
    repo: row.repo,
    branch: row.branch,
    commit: row.commit,
    pr: row.pr,
    linear_id: row.linear_id,
    github_issue: row.github_issue,
    regression_required: row.regression_required,
    created_at: row.created_at,
    updated_at: row.updated_at,
    parent_id: typeof row.parent_id === "string" && checkTaskZone(row.parent_id, ctx) === null ? row.parent_id : null,
    role: row.role,
    version: row.version,
  };
  return { data, body: row.body, title: typeof row.body === "string" ? row.body.split("\n")[0]?.replace(/^#\s*/, "") ?? "" : "", zone: row.zone };
}

function listTasksV1(url: URL, ctx: RequestContext): ApiResult {
  return getDb().transaction(() => listTasksV1Snapshot(url, ctx))();
}

function listTasksV1Snapshot(url: URL, ctx: RequestContext): ApiResult {
  const limit = pageSize(url);
  const cursor = decodeCursor(url.searchParams.get("cursor"));
  const status = url.searchParams.get("status");
  const project = url.searchParams.get("project");
  const clauses = ["seq > $cursor"];
  const params: Record<string, number | string> = { $cursor: cursor };
  if (status) { clauses.push("status = $status"); params.$status = status; }
  if (project) { clauses.push("project = $project"); params.$project = project; }
  if (!ctx.zones.includes("*")) {
    if (ctx.zones.length === 0) clauses.push("1 = 0");
    else {
      const zoneParams = ctx.zones.map((_, index) => `$zone${index}`);
      clauses.push(`zone IN (${zoneParams.join(", ")})`);
      ctx.zones.forEach((zone, index) => { params[`$zone${index}`] = zone; });
    }
  }
  const rows = getDb().query(`SELECT * FROM tasks WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT $limit`).all({ ...params, $limit: limit + 1 }) as Record<string, unknown>[];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const lastReturned = page.at(-1)?.seq;
  return {
    status: 200,
    json: {
      tasks: page.map((row) => taskJson(row, ctx)),
      nextCursor: hasMore && typeof lastReturned === "number" ? String(lastReturned) : null,
      limit,
      cap: PAGE_SIZE_CAP,
    },
  };
}

// The write is already durable here: a git audit failure must not turn into an error that invites a retry.
// `audit: "failed"` is the stable machine-readable marker; `warning` is human text.
function autoCommitOrWarn(message: string): { warning?: string; audit?: "failed" } {
  try { autoCommit(message); return {}; } catch (e) {
    console.error("[aiqa] v1 git audit commit failed", redactString(e instanceof Error ? e.message : String(e)));
    return { warning: "saved, but the git audit commit failed", audit: "failed" };
  }
}

function updateTaskV1(taskId: string, body: Record<string, unknown>, ctx: RequestContext): ApiResult {
  const denied = checkTaskZone(taskId, ctx);
  if (denied) return denied;
  if ("status" in body) throw new Error("status changes are not allowed via PATCH; use /transition or /complete");
  if ("project" in body) throw new Error("project cannot be changed via PATCH; use `aiqa mv <id> --project <name>`");
  if ("parent_id" in body || "role" in body) return { status: 400, json: { error: "Use the parent endpoint to change hierarchy" } };
  const loaded = loadTask(taskId);
  const next = { ...loaded.data } as TaskData;
  for (const key of ["repo", "branch", "commit", "pr", "linear_id", "github_issue"] as const) {
    if (!(key in body)) continue;
    const value = body[key] ?? ""; // null clears, same as ""
    if (typeof value !== "string") throw new Error(`${key} must be a string`);
    assertSingleLine(value, key);
    next[key] = value;
  }
  if ("regression_required" in body) {
    const value = body.regression_required;
    if (value !== true && value !== false && value !== "true" && value !== "false") throw new Error("regression_required must be true or false");
    // Ratchet: once true, it never goes back to false.
    if (!(loaded.data.regression_required === "true" && String(value) === "false")) next.regression_required = String(value);
  }
  for (const key of ["type", "risk", "priority"] as const) if (key in body) (next as Record<string, unknown>)[key] = body[key];
  if (typeof body.expectedVersion === "number") next.version = body.expectedVersion;
  // Only fields in the body are validated, so a task with a legacy stored value stays patchable.
  if ("type" in body && (typeof next.type !== "string" || !isValidTaskKind(next.type))) throw new Error("type must be a valid task kind");
  if ("risk" in body && (typeof next.risk !== "string" || !isValidRisk(next.risk))) throw new Error(`risk must be one of: ${RISK_LEVELS.join(", ")}`);
  if ("priority" in body && (typeof next.priority !== "number" || !Number.isSafeInteger(next.priority))) throw new Error("priority must be a safe integer");
  updateTask(taskId, next, typeof body.body === "string" ? restoreOwnedSection(body.body, loaded.body, "## Test Result") : loaded.body, "api_v1.update", {}, { ctx });
  const warning = autoCommitOrWarn(`aiqa: update ${taskId}`);
  const updated = loadTask(taskId);
  return { status: 200, json: { task: taskJson({ ...updated.data, body: updated.body, zone: taskZoneOrNull(getDb(), updated.data.id) }, ctx), ...warning } };
}

function createTaskV1(body: Record<string, unknown>, ctx: RequestContext): ApiResult {
  const type = body.type;
  const project = body.project;
  const title = body.title;
  const description = body.description;
  const risk = body.risk ?? "medium";
  const zone = createZoneOf(body);
  if (typeof type !== "string" || !isValidTaskKind(type)) throw new Error("type must be a valid task kind");
  if (typeof project !== "string" || !project.trim()) throw new Error("project is required");
  if (typeof title !== "string" || !title.trim()) throw new Error("title is required");
  if (typeof description !== "string" || !description.trim()) throw new Error("description is required");
  if (typeof risk !== "string" || !isValidRisk(risk)) throw new Error(`risk must be one of: ${RISK_LEVELS.join(", ")}`);
  if (typeof zone !== "string" || !isValidZone(zone)) throw new Error("zone must be a valid zone");
  assertSingleLine(project, "project");
  assertSingleLine(title, "title");
  assertNoMarkdownInjection(description, "description");
  requireZone(ctx, zone);
  if (typeof body.parentId === "string") {
    const denied = checkTaskZone(body.parentId, ctx);
    if (denied) return denied;
  }
  for (const key of ["dupReuse", "dupRelated"] as const) {
    const target = body[key];
    if (typeof target === "string") { const denied = checkTaskZone(target, ctx); if (denied) return denied; }
  }
  const dup = resolveDupIntake({ project, title, description, flags: dupFlagsFromBody(body), ctx });
  if (dup.reusedId !== undefined) return { status: 200, json: { id: dup.reusedId, reused: true, ...autoCommitOrWarn(`aiqa: comment ${dup.reusedId} (dup reuse)`) } };
  const at = nowIso();
  const fields: Omit<TaskData, "id"> = {
    type: type as TaskType,
    project,
    status: "backlog",
    risk,
    priority: DEFAULT_PRIORITY,
    repo: typeof body.repo === "string" ? body.repo : "",
    branch: typeof body.branch === "string" ? body.branch : "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: body.regressionRequired === true ? "true" : "false",
    created_at: at,
    updated_at: at,
    parent_id: typeof body.parentId === "string" ? body.parentId : null,
    role: body.role === "epic" ? "epic" : "task",
  };
  const id = createTask(fields, buildTaskBody({ ...fields, id: "" }, title, description), { type, project, ...(dup.relatedId !== undefined ? { related_to: dup.relatedId } : {}) }, ctx, zone);
  if (dup.relatedId !== undefined) withMutationLock(() => addRelated(id, dup.relatedId as string));
  dup.record(id);
  return { status: 201, json: { id, ...autoCommitOrWarn(`aiqa: new ${id}`) } };
}

function listEventsV1(url: URL, ctx: RequestContext): ApiResult {
  const limit = pageSize(url);
  const order = url.searchParams.get("order") ?? "asc";
  if (order !== "asc" && order !== "desc") throw new Error("order must be asc or desc");
  const desc = order === "desc";
  const rawCursor = url.searchParams.get("cursor");
  // Newest first starts above every id; its cursor then continues toward older events.
  const cursor = desc && !rawCursor ? Number.MAX_SAFE_INTEGER : decodeCursor(rawCursor);
  const params: Record<string, number | string> = { $cursor: cursor };
  let visibility = "1 = 1";
  if (!ctx.zones.includes("*")) {
    if (ctx.zones.length === 0) visibility = "task_id IS NULL AND 1 = 0";
    else {
      const zoneParams = ctx.zones.map((_, index) => `$eventZone${index}`);
      // A live task's current zone wins; once the task row is gone, the zone stored on the event applies.
      visibility = `COALESCE((SELECT t.zone FROM tasks t WHERE t.id = events.task_id), events.zone) IN (${zoneParams.join(", ")})`;
      ctx.zones.forEach((zone, index) => { params[`$eventZone${index}`] = zone; });
    }
  }
  const rows = getDb().query(`SELECT id, at, command, task_id, detail, actor FROM events WHERE id ${desc ? "<" : ">"} $cursor AND ${visibility} ORDER BY id ${desc ? "DESC" : "ASC"} LIMIT $limit`).all({ ...params, $limit: limit + 1 }) as Array<Record<string, unknown>>;
  const pageRows = rows.slice(0, limit);
  const events = pageRows.map((row) => ({ id: row.id, at: row.at, command: row.command, taskId: row.task_id, detail: JSON.parse(String(row.detail)), actor: row.actor }));
  const hasMore = rows.length > limit;
  const lastReturned = pageRows.at(-1)?.id;
  return { status: 200, json: { events, nextCursor: hasMore && typeof lastReturned === "number" ? String(lastReturned) : null, limit, cap: PAGE_SIZE_CAP } };
}

function listProjectsV1(ctx: RequestContext): ApiResult {
  const db = getDb();
  const rows = (ctx.zones.includes("*")
    ? db.query("SELECT project FROM project_profiles UNION SELECT project FROM tasks ORDER BY project LIMIT ?").all(PAGE_SIZE_CAP + 1)
    : ctx.zones.length === 0 ? [] : db.query(`SELECT DISTINCT project FROM tasks WHERE zone IN (${ctx.zones.map(() => "?").join(",")}) ORDER BY project LIMIT ?`).all(...ctx.zones, PAGE_SIZE_CAP + 1)) as Array<{ project: string }>;
  const truncated = rows.length > PAGE_SIZE_CAP;
  const projects = rows.slice(0, PAGE_SIZE_CAP).map((row) => row.project);
  return { status: 200, json: truncated ? { projects, cap: PAGE_SIZE_CAP, truncated: true } : { projects } };
}

export const API_V1_ROUTES: V1RouteDef[] = [
  {
    method: "GET",
    pattern: /^\/api\/v1\/health$/,
    requiredScope: null,
    name: "GET /api/v1/health",
    idempotency: "off",
    handler: () => ({ status: 200, json: { ok: true, version: "v1" } }),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/tasks$/,
    requiredScope: "task:read",
    name: "GET /api/v1/tasks",
    idempotency: "off",
    handler: (_params, { url, requestContext }) => {
      try { return listTasksV1(url, requestContext); } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks$/,
    requiredScope: "task:create",
    name: "POST /api/v1/tasks",
    idempotency: "optional",
    handler: async (_params, { req, requestContext }) => {
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try { return createTaskV1(parsed.body as Record<string, unknown>, requestContext); } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/whoami$/,
    requiredScope: null,
    name: "GET /api/v1/whoami",
    idempotency: "off",
    handler: (_params, { requestContext }) => ({
      status: 200,
      json: {
        principalId: requestContext.principalId,
        principalType: requestContext.principalType,
        scopes: requestContext.scopes,
        zones: requestContext.zones,
      },
    }),
  },
  {
    // Reuses src/server/api.ts's getTask() verbatim -- same 404/400 behavior as the legacy
    // GET /api/tasks/:id route, no duplicated lookup logic.
    method: "GET",
    pattern: /^\/api\/v1\/tasks\/([^/]+)$/,
    requiredScope: "task:read",
    name: "GET /api/v1/tasks/:id",
    idempotency: "off",
    handler: (params, { requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      return denied ?? mapV1Result(getTask(params[0], requestContext), requestContext);
    },
  },
  {
    // Reuses src/server/api.ts's postMove() verbatim, including its VersionConflictError -> 409
    // mapping (see api.ts's mutate()) -- expectedVersion is passed straight through to
    // runMove()/updateTask()'s existing CAS check when present; when absent, behavior is
    // identical to the legacy move route (no CAS).
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/move$/,
    requiredScope: "task:transition",
    name: "POST /api/v1/tasks/:id/move",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      // leaseToken is Phase 6 (docs/architecture/agent-work-ledger-plan.md Section 9): threaded
      // straight through to runMove()'s leaseTransitionProblems() ownership check, same as
      // expectedVersion is threaded to updateTask()'s CAS check. force is Phase 10 (commit 3): this
      // route explicitly destructures a fixed field list off the parsed body (unlike some other
      // /api/v1 routes that forward the whole body), so a new `force` field on the wire would
      // otherwise be silently dropped here even though runMove()/postMove() both already accept
      // it -- it has to be added to this destructure and the postMove() call below by hand.
      const { status, expectedVersion, leaseToken, force } = parsed.body as {
        status?: unknown;
        expectedVersion?: unknown;
        leaseToken?: unknown;
        force?: unknown;
      };
      return postMove(
        params[0],
        {
          status: typeof status === "string" ? status : undefined,
          ...(typeof expectedVersion === "number" ? { expectedVersion } : {}),
          ...(typeof leaseToken === "string" ? { leaseToken } : {}),
          ...(typeof force === "boolean" ? { force } : {}),
        },
        requestContext
      );
    },
  },
  {
    method: "PATCH",
    pattern: /^\/api\/v1\/tasks\/([^/]+)$/,
    requiredScope: "task:update",
    name: "PATCH /api/v1/tasks/:id",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try { return updateTaskV1(params[0], parsed.body as Record<string, unknown>, requestContext); } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/transition$/,
    requiredScope: "task:transition",
    name: "POST /api/v1/tasks/:id/transition",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      return postMove(params[0], parsed.body as { status?: string; expectedVersion?: number; leaseToken?: string; force?: boolean }, requestContext);
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/comments$/,
    requiredScope: "task:update",
    name: "POST /api/v1/tasks/:id/comments",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try {
        runComment(params[0], String((parsed.body as { text?: unknown })?.text ?? ""), requestContext);
        return { status: 200, json: { ok: true, ...autoCommitOrWarn(`aiqa: comment ${params[0]}`) } };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/evidence$/,
    requiredScope: "evidence:write",
    name: "POST /api/v1/tasks/:id/evidence",
    idempotency: "optional",
    handler: async (params, { req, url, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      try {
        const png = Buffer.from(await req.arrayBuffer());
        attachEvidencePng(params[0], png, url.searchParams.get("caption") ?? undefined, requestContext);
        const warning = autoCommitOrWarn(`aiqa: attach evidence to ${params[0]}`);
        const evidence = listEvidence(requireTaskId(params[0]));
        const page = evidence.slice(0, PAGE_SIZE_CAP);
        return { status: 201, json: evidence.length > PAGE_SIZE_CAP ? { ok: true, evidence: page, cap: PAGE_SIZE_CAP, truncated: true, ...warning } : { ok: true, evidence: page, ...warning } };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/verifications$/,
    requiredScope: "verification:write",
    name: "POST /api/v1/tasks/:id/verifications",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try {
        const body = parsed.body as Record<string, unknown>;
        const command = body.command;
        const exitCode = body.exitCode;
        if (typeof command !== "string" || !command.trim()) throw new Error("command is required");
        if (!Number.isInteger(exitCode)) throw new Error("exitCode must be an integer");
        const verification = createVerificationRun(params[0], {
          command,
          exitCode: exitCode as number,
          output: typeof body.output === "string" ? body.output : "",
          commitHash: typeof body.commitHash === "string" ? body.commitHash : "",
          created_at: nowIso(),
        }, requestContext);
        return { status: 201, json: { verification } };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/complete$/,
    requiredScope: "task:transition",
    name: "POST /api/v1/tasks/:id/complete",
    idempotency: "optional",
    handler: (params, { requestContext }) => {
      const denied = checkTaskZone(params[0], requestContext);
      if (denied) return denied;
      try { runDone(params[0], requestContext); return { status: 200, json: { ok: true, ...autoCommitOrWarn(`aiqa: done ${params[0]}`) } }; } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    // FIX F1: `lease:claim` is ALREADY used by next.ts's claim path
    // (requireScope(ctx, "lease:claim") in src/commands/next.ts) -- reusing it here for
    // task_leases acquisition is a deliberate widening, not a new dedicated scope: any token
    // already minted with lease:claim for `next` gains lease-acquisition authority too, and vice
    // versa.
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/claim$/,
    requiredScope: "lease:claim",
    name: "POST /api/v1/tasks/:id/claim",
    idempotency: "required",
    handler: async (params, { req, requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const { ttlMs } = parsed.body as { ttlMs?: unknown };
      try {
        const { lease, rawToken } = withMutationLock(() =>
          claimTaskLease(getDb(), taskId, requestContext, typeof ttlMs === "number" ? { ttlMs } : undefined)
        );
        return { status: 200, json: { ...leaseJson(lease), leaseToken: rawToken } };
      } catch (err) {
        return mapLeaseError(err, requestContext);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/leases\/([^/]+)\/heartbeat$/,
    requiredScope: "lease:heartbeat",
    name: "POST /api/v1/leases/:id/heartbeat",
    idempotency: "off", // high-frequency, no benefit
    handler: async (params, { req, requestContext }) => {
      const denied = checkLeaseZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const { leaseToken, ttlMs } = parsed.body as { leaseToken?: unknown; ttlMs?: unknown };
      if (typeof leaseToken !== "string" || leaseToken.length === 0) {
        return { status: 400, json: { error: "leaseToken is required" } };
      }
      try {
        const lease = withMutationLock(() =>
          heartbeatLease(getDb(), params[0], requestContext, leaseToken, typeof ttlMs === "number" ? { ttlMs } : undefined)
        );
        return { status: 200, json: leaseJson(lease) };
      } catch (err) {
        return mapLeaseError(err, requestContext);
      }
    },
  },
  {
    // Idempotent (per FIX M5, ownership is still checked first): releasing an already-released
    // lease returns 200, never re-throwing.
    method: "POST",
    pattern: /^\/api\/v1\/leases\/([^/]+)\/release$/,
    requiredScope: "lease:heartbeat",
    name: "POST /api/v1/leases/:id/release",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkLeaseZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const { leaseToken } = parsed.body as { leaseToken?: unknown };
      if (typeof leaseToken !== "string" || leaseToken.length === 0) {
        return { status: 400, json: { error: "leaseToken is required" } };
      }
      try {
        const lease = withMutationLock(() => releaseLease(getDb(), params[0], requestContext, leaseToken));
        return { status: 200, json: leaseJson(lease) };
      } catch (err) {
        return mapLeaseError(err, requestContext);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/leases\/([^/]+)\/abandon$/,
    requiredScope: "lease:heartbeat",
    name: "POST /api/v1/leases/:id/abandon",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkLeaseZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const { leaseToken, reason } = parsed.body as { leaseToken?: unknown; reason?: unknown };
      if (typeof leaseToken !== "string" || leaseToken.length === 0) {
        return { status: 400, json: { error: "leaseToken is required" } };
      }
      try {
        const lease = withMutationLock(() =>
          abandonLease(getDb(), params[0], requestContext, leaseToken, typeof reason === "string" ? reason : undefined)
        );
        return { status: 200, json: leaseJson(lease) };
      } catch (err) {
        return mapLeaseError(err, requestContext);
      }
    },
  },
  {
    // Admin override -- FIX B3/B6: `deniesAdminViaSharedToken()` (below) closes local shared-token
    // auth off this route entirely (local operators use the CLI escape hatch,
    // `aiqa lease force-release`, instead -- see src/commands/lease.ts).
    method: "POST",
    pattern: /^\/api\/v1\/leases\/([^/]+)\/force-release$/,
    requiredScope: "admin:policies",
    name: "POST /api/v1/leases/:id/force-release",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const denied = checkLeaseZone(params[0], requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const { reason } = parsed.body as { reason?: unknown };
      if (typeof reason !== "string" || reason.trim().length === 0) {
        return { status: 400, json: { error: "reason is required" } };
      }
      try {
        const lease = withMutationLock(() => forceReleaseLease(getDb(), params[0], requestContext, reason));
        return { status: 200, json: leaseJson(lease) };
      } catch (err) {
        return mapLeaseError(err, requestContext);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/links$/,
    requiredScope: "task:update",
    name: "POST /api/v1/tasks/:id/links",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req, "system, relation, and externalId are required strings");
      if (!parsed.ok) return parsed.result;
      if (parsed.body === null || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
        return { status: 400, json: { error: "system, relation, and externalId are required strings" } };
      }
      const { system, relation, externalId, url, metadata } = parsed.body as Record<string, unknown>;
      if (typeof system !== "string" || typeof relation !== "string" || typeof externalId !== "string") {
        return { status: 400, json: { error: "system, relation, and externalId are required strings" } };
      }
      if (url !== undefined && typeof url !== "string") return { status: 400, json: { error: "url must be a string" } };
      if (metadata !== undefined && typeof metadata !== "string") {
        return { status: 400, json: { error: "metadata must be a JSON string" } };
      }
      try {
        const link = withMutationLock(() =>
          addTaskLink(getDb(), taskId, {
            system,
            relation,
            externalId,
            ...(typeof url === "string" ? { url } : {}),
            ...(typeof metadata === "string" ? { metadata } : {}),
          }, requestContext)
        );
        return { status: 200, json: taskLinkJson(link) };
      } catch (err) {
        return mapTaskLinkError(err, requestContext);
      }
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/links$/,
    requiredScope: "task:read",
    name: "GET /api/v1/tasks/:id/links",
    idempotency: "off",
    handler: (params, { requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      try {
        const links = listTaskLinks(getDb(), taskId);
        const page = links.slice(0, PAGE_SIZE_CAP).map(taskLinkJson);
        return { status: 200, json: links.length > PAGE_SIZE_CAP ? { links: page, cap: PAGE_SIZE_CAP, truncated: true } : { links: page } };
      } catch (err) {
        return mapTaskLinkError(err, requestContext);
      }
    },
  },
  {
    method: "DELETE",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/links$/,
    requiredScope: "task:update",
    name: "DELETE /api/v1/tasks/:id/links",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req, "system, relation, and externalId are required strings");
      if (!parsed.ok) return parsed.result;
      if (parsed.body === null || typeof parsed.body !== "object" || Array.isArray(parsed.body)) {
        return { status: 400, json: { error: "system, relation, and externalId are required strings" } };
      }
      const { system, relation, externalId } = parsed.body as Record<string, unknown>;
      if (typeof system !== "string" || typeof relation !== "string" || typeof externalId !== "string") {
        return { status: 400, json: { error: "system, relation, and externalId are required strings" } };
      }
      try {
        const link = withMutationLock(() =>
          removeTaskLink(getDb(), taskId, { system, relation, externalId }, requestContext)
        );
        return { status: 200, json: taskLinkJson(link) };
      } catch (err) {
        return mapTaskLinkError(err, requestContext);
      }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/reviews$/,
    requiredScope: "review:submit",
    name: "POST /api/v1/tasks/:id/reviews",
    idempotency: "optional",
    handler: async (params, { req, requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      const body = parsed.body as Record<string, unknown>;
      for (const key of FORBIDDEN_REVIEW_BODY_KEYS) {
        if (key in body) {
          return { status: 400, json: { error: `request body must not include "${key}"` } };
        }
      }
      const { verdict, findings } = body as { verdict?: unknown; findings?: unknown };
      if (verdict !== "approved" && verdict !== "changes_requested" && verdict !== "rejected") {
        return { status: 400, json: { error: "verdict must be one of: approved, changes_requested, rejected" } };
      }
      try {
        const review = withMutationLock(() =>
          submitReview(getDb(), taskId, requestContext, {
            verdict,
            ...(typeof findings === "string" ? { findings } : {}),
          })
        );
        return { status: 200, json: reviewJson(review) };
      } catch (err) {
        return mapReviewError(err, requestContext);
      }
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/tasks\/([^/]+)\/reviews$/,
    requiredScope: "task:read",
    name: "GET /api/v1/tasks/:id/reviews",
    idempotency: "off",
    handler: (params, { requestContext }) => {
      const taskId = params[0];
      const denied = checkTaskZone(taskId, requestContext);
      if (denied) return denied;
      const db = getDb();
      const reviews = listReviews(db, taskId);
      // CURRENT/STALE annotation, computed at list time -- matches src/commands/show.ts's
      // renderAttemptsSection precedent of visibility before `aiqa done`. Delegates to
      // core/reviews.ts's annotateReviewCurrency(), the single source of truth.
      const annotated = annotateReviewCurrency(db, taskId, reviews).map((r) => ({ ...reviewJson(r), current: r.current }));
      const page = annotated.slice(0, PAGE_SIZE_CAP);
      return { status: 200, json: annotated.length > PAGE_SIZE_CAP ? { reviews: page, cap: PAGE_SIZE_CAP, truncated: true } : { reviews: page } };
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/events$/,
    requiredScope: "task:read",
    name: "GET /api/v1/events",
    idempotency: "off",
    handler: (_params, { url, requestContext }) => {
      try { return listEventsV1(url, requestContext); } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/projects$/,
    requiredScope: "project:read",
    name: "GET /api/v1/projects",
    idempotency: "off",
    handler: (_params, { requestContext }) => listProjectsV1(requestContext),
  },
  {
    method: "GET",
    pattern: /^\/api\/v1\/principals$/,
    requiredScope: "admin:principals",
    name: "GET /api/v1/principals",
    idempotency: "off",
    handler: () => {
      const principals = listPrincipals();
      const page = principals.slice(0, PAGE_SIZE_CAP);
      return { status: 200, json: principals.length > PAGE_SIZE_CAP ? { principals: page, cap: PAGE_SIZE_CAP, truncated: true } : { principals: page } };
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/principals$/,
    requiredScope: "admin:principals",
    name: "POST /api/v1/principals",
    idempotency: "optional",
    handler: async (_params, { req, requestContext }) => {
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try {
        const body = parsed.body as Record<string, unknown>;
        const name = body.name;
        const type = body.type;
        if (typeof name !== "string" || !name.trim()) throw new Error("name is required");
        if (type !== "human" && type !== "agent" && type !== "service") throw new Error("type must be one of: human, agent, service");
        return { status: 201, json: { principal: createPrincipal({ name, type: type as PrincipalType }) } };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/principals\/([^/]+)\/tokens$/,
    requiredScope: "admin:tokens",
    name: "POST /api/v1/principals/:id/tokens",
    idempotency: "required",
    handler: async (params, { req, requestContext }) => {
      const parsed = await parseJsonBody(req);
      if (!parsed.ok) return parsed.result;
      try {
        const body = parsed.body as Record<string, unknown>;
        if (!Array.isArray(body.scopes) || body.scopes.some((scope) => typeof scope !== "string" || !isScope(scope))) {
          throw new Error("scopes must be an array of known scopes");
        }
        if (!Array.isArray(body.zones) || body.zones.some((zone) => typeof zone !== "string")) {
          throw new Error("zones must be an array of strings");
        }
        if (typeof body.expiresAt !== "string") throw new Error("expiresAt is required");
        const minted = mintToken({ principalId: params[0], scopes: body.scopes as Scope[], zones: body.zones as string[], expiresAt: body.expiresAt });
        return {
          status: 201,
          json: { token: minted.rawToken, id: minted.record.id, principalId: minted.record.principalId, scopes: minted.record.scopes, zones: minted.record.zones, expiresAt: minted.record.expiresAt, createdAt: minted.record.createdAt },
        };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
  {
    method: "POST",
    pattern: /^\/api\/v1\/tokens\/([^/]+)\/revoke$/,
    requiredScope: "admin:tokens",
    name: "POST /api/v1/tokens/:id/revoke",
    idempotency: "optional",
    handler: (params, { requestContext }) => {
      try {
        const record = revokeToken(params[0]);
        return { status: 200, json: { id: record.id, principalId: record.principalId, revokedAt: record.revokedAt } };
      } catch (err) { return mapV1Error(err, requestContext); }
    },
  },
];

export const API_V1_RESPONSE_STATUSES: Readonly<Record<string, readonly number[]>> = {
  "GET /api/v1/health": [200],
  "GET /api/v1/tasks": [200, 400, 403, 500],
  "POST /api/v1/tasks": [200, 201, 400, 403, 404, 409, 411, 500, 503],
  "GET /api/v1/whoami": [200],
  "GET /api/v1/tasks/:id": [200, 400, 403, 404, 500],
  "POST /api/v1/tasks/:id/move": [200, 400, 403, 404, 409, 411, 500, 503],
  "PATCH /api/v1/tasks/:id": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/transition": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/comments": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/evidence": [201, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/verifications": [201, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/complete": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/claim": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/leases/:id/heartbeat": [200, 400, 403, 404, 409, 411, 500],
  "POST /api/v1/leases/:id/release": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/leases/:id/abandon": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/leases/:id/force-release": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/links": [200, 400, 403, 404, 409, 411, 500, 503],
  "GET /api/v1/tasks/:id/links": [200, 403, 404, 500],
  "DELETE /api/v1/tasks/:id/links": [200, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tasks/:id/reviews": [200, 400, 403, 404, 409, 411, 500, 503],
  "GET /api/v1/tasks/:id/reviews": [200, 403, 404, 500],
  "GET /api/v1/events": [200, 400, 403, 500],
  "GET /api/v1/projects": [200, 403, 500],
  "GET /api/v1/principals": [200, 403, 500],
  "POST /api/v1/principals": [201, 400, 403, 409, 411, 500, 503],
  "POST /api/v1/principals/:id/tokens": [201, 400, 403, 404, 409, 411, 500, 503],
  "POST /api/v1/tokens/:id/revoke": [200, 403, 404, 409, 411, 500, 503],
};

// FIX B6: local-mode shared-token auth (isAuthorizedRequest()'s loopback-token check, see
// src/server/security.ts) resolves to localHumanContext(), which grants the FULL SCOPES set --
// including every `admin:*` scope -- because it's meant to authorize the loopback-only board UI,
// not a remote-admin-shaped operation. This predicate is the single enforcement point server.ts's
// /api/v1 dispatcher calls, right before requireScope(), including the Phase 13 principal/token
// administration routes. Extracted as a standalone, directly unit-testable function rather than
// inlined in server.ts for exactly that reason.
export function deniesAdminViaSharedToken(route: Pick<V1RouteDef, "requiredScope">, kind: AuthKind): boolean {
  return route.requiredScope !== null && route.requiredScope.startsWith("admin:") && kind === "shared-token";
}
