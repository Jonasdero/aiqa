import fs from "node:fs";
import path from "node:path";
import { AuthorizationError, type RequestContext } from "../core/context";
import { evidenceTaskDir } from "../core/paths";
import { computeStats, countPapercuts, deleteProject, deleteTask, distinctProjects, listRegressions, loadTask, progressAndBlocked, queryChildrenWithBody, searchTasksWithBody, taskExists, taskSummaries, requireTaskId, VersionConflictError } from "../core/store";
import { listEvidence } from "../core/evidence";
import { autoCommit, hasGitRepo, isAutoCommitEnabled, gitLogForTask, gitDiffForTask } from "../core/git";
import { isValidTaskKind, TASK_ID_PATTERN, TASK_KINDS, titleOf } from "../core/task";
import { STATUSES, ATTENTION_STATUSES } from "../core/status";
import { getDb } from "../core/db";
import { isCheckSection, runCheck } from "../commands/check";
import { attachEvidencePng } from "../commands/attach";
import { runAddCriterion, runAddTestPlanItem } from "../commands/criteria";
import { runMove } from "../commands/move";
import { runRegressionAdd } from "../commands/regression";
import { dupFlagsFromBody, runNew } from "../commands/new";
import { DuplicateIntakeError } from "../commands/similar";
import { runLink } from "../commands/link";
import { runComment } from "../commands/comment";
import { runPass } from "../commands/pass";
import { runFail } from "../commands/fail";
import { runDone } from "../commands/done";
import { runPriority } from "../commands/priority";
import { runPapercutList, runPapercutResolve, runPapercutIgnore, runPapercutPromote } from "../commands/papercut";
import { isValidPapercutCategory, isValidPapercutStatus, PAPERCUT_CATEGORIES, PAPERCUT_STATUSES } from "../core/papercut";

export type ApiResult = { status: number; json?: unknown; bytes?: Uint8Array; contentType?: string; headers?: Record<string, string> };

function notFoundOr500(err: unknown): ApiResult {
  const message = err instanceof Error ? err.message : String(err);
  // Only the genuine "task doesn't exist" shape (loadTask/loadTaskWith's `Task not found: ${id}`)
  // is a 404 — a bare /not found/i also matches unrelated errors like frontmatter's
  // "Heading not found: ## Acceptance Criteria", which return a 400 instead.
  if (/^Task not found:/.test(message)) return { status: 404, json: { error: message } };
  return { status: 400, json: { error: message } };
}

function visibleTaskIds(ctx: RequestContext): Set<string> {
  if (ctx.zones.length === 0) return new Set();
  const rows = getDb().query(`SELECT id FROM tasks WHERE zone IN (${ctx.zones.map(() => "?").join(",")})`).all(...ctx.zones) as Array<{ id: string }>;
  return new Set(rows.map((row) => row.id));
}

function visibleHierarchy(ids: Set<string>): { progress: Map<string, { done: number; total: number }>; blocked: Set<string> } {
  const rows = getDb().query("SELECT id, parent_id, status FROM tasks").all() as Array<{ id: string; parent_id: string | null; status: string }>;
  const progress = new Map<string, { done: number; total: number }>();
  for (const row of rows) {
    if (!ids.has(row.id) || !row.parent_id || !ids.has(row.parent_id)) continue;
    const value = progress.get(row.parent_id) ?? { done: 0, total: 0 };
    value.total++;
    if (row.status === "done") value.done++;
    progress.set(row.parent_id, value);
  }
  const dependencies = getDb().query("SELECT d.task_id, d.depends_on_id FROM task_dependencies d JOIN tasks t ON t.id=d.depends_on_id WHERE t.status != 'done'").all() as Array<{ task_id: string; depends_on_id: string }>;
  return { progress, blocked: new Set(dependencies.filter((d) => ids.has(d.task_id) && ids.has(d.depends_on_id)).map((d) => d.task_id)) };
}

export function getBoard(project?: string, ctx?: RequestContext): ApiResult {
  return getDb().transaction(() => getBoardSnapshot(project, ctx))();
}

function getBoardSnapshot(project?: string, ctx?: RequestContext): ApiResult {
  // Columns are built from a taskSummaries() call filtered to the requested project (pushed down
  // to the DB query), so only that project's rows are fetched/have title+childProgress computed --
  // not every project's, regardless of which one is selected.
  const ids = ctx && !ctx.zones.includes("*") ? visibleTaskIds(ctx) : null;
  const visible = ids ? visibleHierarchy(ids) : null;
  const rows = taskSummaries(project ? { project } : {}).filter((row) => !ids || ids.has(row.id)).map((row) => ids && visible ? { ...row, parent_id: row.parent_id && ids.has(row.parent_id) ? row.parent_id : null, childProgress: visible.progress.get(row.id) ?? null, blocked: visible.blocked.has(row.id) } : row);
  const columns = STATUSES
    .map((status) => ({ status, tasks: rows.filter((r) => r.status === status) }))
    .filter((c) => c.tasks.length > 0);
  // Additive field (not in the original Task 5 interface list) so the topbar's audit indicator
  // (Visual Direction: "a small dot: green 'audit on' when isAutoCommitEnabled()") has a cheap,
  // already-loaded-on-every-view source instead of a dedicated endpoint.
  // The project-filter dropdown needs every project regardless of the current filter -- this is
  // the ONLY thing that still needs to see every project's rows, so it's a dedicated cheap
  // (no-body, no-join) DISTINCT query rather than deriving from the (now-filtered) rows above.
  const projects = ids ? [...new Set(taskSummaries().filter((row) => ids.has(row.id)).map((row) => row.project))].sort() : distinctProjects();
  // Open-papercut count, scoped to the same project filter as the columns above, so the topbar
  // nudge matches whatever project the board is currently showing rather than a global figure.
  const openPapercutCount = ids ? 0 : countPapercuts({ status: "open", project });
  return {
    status: 200,
    json: { statuses: STATUSES, columns, auditEnabled: isAutoCommitEnabled(), projects, openPapercutCount },
  };
}

const PAGE_SIZE_CAP = 100;

// A single task detail view's own parent/children lists are bounded by that one task's hierarchy
// (one parent, its direct children) — not board-wide. Children use queryChildrenWithBody (one
// bulk query, body included) rather than the all-parents-at-once aggregate query that
// getBoard/taskSummaries use to avoid N+1 across the board, or a per-child loadTask() round trip.
export function getTask(id: string, ctx?: RequestContext): ApiResult {
  return getDb().transaction(() => getTaskSnapshot(id, ctx))();
}

function getTaskSnapshot(id: string, ctx?: RequestContext): ApiResult {
  if (!TASK_ID_PATTERN.test(id)) return { status: 400, json: { error: `Invalid task id: ${id}` } };
  try {
    const { data, body } = loadTask(id);
    const visible = ctx && !ctx.zones.includes("*") ? visibleTaskIds(ctx) : null;
    if (visible && !visible.has(data.id)) return { status: 404, json: { error: `Task not found: ${id}` } };
    if (visible && data.parent_id && !visible.has(data.parent_id)) data.parent_id = null;
    const title = titleOf(body);
    const allEvidence = listEvidence(data.id);
    const allRegressions = listRegressions(data.id);

    let parent: { id: string; title: string; status: string } | null = null;
    if (data.parent_id) {
      try {
        const p = loadTask(data.parent_id);
        parent = { id: data.parent_id, title: titleOf(p.body), status: p.data.status };
      } catch {
        // parent_id points at a task that no longer exists/loads — treat as no parent rather than 500.
        parent = null;
      }
    }
    const allChildren = queryChildrenWithBody(data.id).filter(({ data }) => !visible || visible.has(data.id)).map(({ data, body: childBody }) => ({ id: data.id, title: titleOf(childBody), status: data.status }));
    const evidence = allEvidence.slice(0, PAGE_SIZE_CAP);
    const regressions = allRegressions.slice(0, PAGE_SIZE_CAP);
    const children = allChildren.slice(0, PAGE_SIZE_CAP);
    const truncated = allEvidence.length > PAGE_SIZE_CAP || allRegressions.length > PAGE_SIZE_CAP || allChildren.length > PAGE_SIZE_CAP;

    const json = { data, body, title, evidence, regressions, parent, children };
    return { status: 200, json: truncated ? { ...json, cap: PAGE_SIZE_CAP, truncated: true } : json };
  } catch (err) {
    return notFoundOr500(err);
  }
}

export function getTaskGit(id: string): ApiResult {
  if (!TASK_ID_PATTERN.test(id)) return { status: 400, json: { error: `Invalid task id: ${id}` } };
  if (!taskExists(id)) return { status: 404, json: { error: `Task not found: ${id}` } };
  if (!hasGitRepo()) return { status: 200, json: { enabled: false } };
  const canonicalId = requireTaskId(id);
  return { status: 200, json: { enabled: true, log: gitLogForTask(canonicalId), diff: gitDiffForTask(canonicalId) } };
}

// Roughly a 90-100 char window (SNIPPET_RADIUS on each side of the matched term) — bounded so a
// search result card never carries a whole task body, just enough context around the hit.
const SNIPPET_RADIUS = 45;

// A short excerpt of `body` centered on the first case-insensitive occurrence of `term`, with a
// leading/trailing "…" when the window doesn't reach the body's own start/end. Returns undefined
// when `term` isn't found in this body at all (e.g. the row matched only on `project`) — getSearch
// omits the `snippet` field for that result rather than fabricating one.
function bodySnippet(body: string, term: string): string | undefined {
  const idx = body.toLowerCase().indexOf(term.toLowerCase());
  if (idx === -1) return undefined;
  const start = Math.max(0, idx - SNIPPET_RADIUS);
  const end = Math.min(body.length, idx + term.length + SNIPPET_RADIUS);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < body.length ? "…" : "";
  return prefix + body.slice(start, end).trim() + suffix;
}

export function getSearch(term: string, project?: string, ctx?: RequestContext): ApiResult {
  return getDb().transaction(() => getSearchSnapshot(term, project, ctx))();
}

function getSearchSnapshot(term: string, project?: string, ctx?: RequestContext): ApiResult {
  try {
    // Reuses taskSummaries' childProgress/blocked aggregate queries (progressAndBlocked -- cheap,
    // no body, always full-table) but derives title/snippet straight from searchTasksWithBody's own
    // hits, instead of taskSummaries()'s O(all tasks) queryTasksWithBody() pass just to build a
    // title lookup Map.
    const { progressByParent, blockedIds } = progressAndBlocked();
    const visible = ctx && !ctx.zones.includes("*") ? visibleTaskIds(ctx) : null;
    const hierarchy = visible ? visibleHierarchy(visible) : null;
    const results = searchTasksWithBody(term, project ? { project } : {}).filter(({ data }) => !visible || visible.has(data.id)).map(({ data, body }) => ({
      ...data,
      parent_id: visible && data.parent_id && !visible.has(data.parent_id) ? null : data.parent_id,
      title: titleOf(body),
      childProgress: hierarchy ? hierarchy.progress.get(data.id) ?? null : progressByParent.get(data.id) ?? null,
      blocked: hierarchy ? hierarchy.blocked.has(data.id) : blockedIds.has(data.id),
      snippet: bodySnippet(body, term),
    }));
    return { status: 200, json: { term, results } };
  } catch (err) {
    return { status: 400, json: { error: err instanceof Error ? err.message : String(err) } };
  }
}

export function getStats(project?: string, ctx?: RequestContext): ApiResult {
  return getDb().transaction(() => getStatsSnapshot(project, ctx))();
}

function getStatsSnapshot(project?: string, ctx?: RequestContext): ApiResult {
  if (!ctx || ctx.zones.includes("*")) return { status: 200, json: computeStats(project ? { project } : {}) };
  const ids = visibleTaskIds(ctx);
  const rows = taskSummaries(project ? { project } : {}).filter((row) => ids.has(row.id));
  const byStatus = STATUSES.map((status): [string, number] => [status, rows.filter((r) => r.status === status).length]).filter(([, n]) => n > 0);
  const projects = [...new Set(rows.map((r) => r.project))];
  const byProject = projects.map((name): [string, number] => [name, rows.filter((r) => r.project === name).length]).sort(([a], [b]) => a.localeCompare(b));
  const byProjectStatus = [...byProject].sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b)).map(([name]): [string, [string, number][]] => [name, STATUSES.map((status): [string, number] => [status, rows.filter((r) => r.project === name && r.status === status).length]).filter(([, n]) => n > 0)]);
  const attention = projects.map((name): [string, number] => [name, rows.filter((r) => r.project === name && (ATTENTION_STATUSES as readonly string[]).includes(r.status)).length]).filter(([, n]) => n > 0).sort(([a, ac], [b, bc]) => bc - ac || a.localeCompare(b));
  const regressions = rows.length ? (getDb().query(`SELECT COUNT(*) AS count FROM regressions WHERE task_id IN (${rows.map(() => "?").join(",")})`).get(...rows.map((r) => r.id)) as { count: number }).count : 0;
  return { status: 200, json: { total: rows.length, byStatus, byProject, regressions, byProjectStatus, attention } };
}

const EVIDENCE_FILE_PATTERN = /^evidence-\d{4,}\.png$/;

export function getEvidence(id: string, file: string): ApiResult {
  if (!TASK_ID_PATTERN.test(id)) return { status: 400, json: { error: `Invalid task id: ${id}` } };
  if (!EVIDENCE_FILE_PATTERN.test(file)) return { status: 400, json: { error: `Invalid evidence filename: ${file}` } };
  const dir = path.resolve(evidenceTaskDir(requireTaskId(id)));
  const full = path.resolve(dir, file);
  if (full !== path.join(dir, file) || !full.startsWith(dir + path.sep)) {
    return { status: 400, json: { error: "Invalid evidence path" } };
  }
  if (!fs.existsSync(full)) return { status: 404, json: { error: "Evidence not found" } };
  return { status: 200, bytes: fs.readFileSync(full), contentType: "image/png" };
}

// ---- Write handlers: each calls the EXACT command function the CLI calls, then autoCommit with
// the same message convention — mirroring cli.ts line-for-line, so the HTTP layer adds no new write
// path and no new trust boundary (every gate/injection-guard in the command function still applies).

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Two-phase error handling (do not conflate): if the command function throws, nothing was committed
// to SQLite — return 400, safe to retry. If it succeeds but the subsequent autoCommit throws, the
// mutation is ALREADY durable in SQLite — return 200 with a non-blocking warning (never 400, which
// would invite a retry that duplicates the action).
function mutate(fn: () => void, message: string | (() => string), extra?: () => Record<string, unknown>): ApiResult {
  try {
    fn();
  } catch (e) {
    // FIX F1 (phase 4): a stale-version write raced another writer's updateTask() and lost the
    // CAS check. Checked BEFORE the not-found regex below -- VersionConflictError's message also
    // starts with "Conflict:", never matching /^Task not found:/, but the ordering keeps the two
    // outcomes explicitly distinct rather than relying on that. This mapping MUST live here, not
    // in notFoundOr500 above: notFoundOr500 is read-only and no write handler ever calls it, so a
    // 409 branch placed there would silently never fire.
    if (e instanceof VersionConflictError) {
      return {
        status: 409,
        json: { error: e.message, code: e.code, taskId: e.taskId, expectedVersion: e.expectedVersion, actualVersion: e.actualVersion },
      };
    }
    // Phase 10 (commit 3): an unauthorized --force move (postMove -> runMove -> requireScope(ctx,
    // "admin:policies")) throws AuthorizationError, which -- absent this branch -- would fall
    // through to the generic 400 below. The correct HTTP status for "authenticated but not
    // permitted" is 403, not 400 (400 wrongly implies the request body/shape was bad and invites a
    // pointless retry with the same, still-forbidden, credentials). Both AuthorizationError codes
    // (missing_scope from this path, and forbidden_zone from a hypothetical future zone-gated
    // write reaching mutate()) map to the same 403 here -- both mean "the authenticated caller is
    // not allowed to do this," just for different reasons -- while `code` is still surfaced
    // separately so a client can tell which one fired without the two ever being confused for a
    // single generic string. AuthorizationError.message/.detail are documented (src/core/
    // context.ts) to contain ONLY the scope/zone string, never a principal id/name/token, so
    // surfacing e.message here is safe.
    if (e instanceof AuthorizationError) {
      return { status: 403, json: { error: e.message, code: e.code } };
    }
    if (e instanceof DuplicateIntakeError) {
      return { status: 409, json: { error: e.message, code: e.code, candidates: e.candidates } };
    }
    // Both the task and the project "not found" shapes map to 404 (deleteProject throws
    // `Project not found: ${name}`, mirroring loadTask's `Task not found: ${id}`).
    if (/^Task not found:/.test(msg(e)) || /^Project not found:/.test(msg(e))) return { status: 404, json: { error: msg(e) } };
    return { status: 400, json: { error: msg(e) } };
  }
  try {
    autoCommit(typeof message === "function" ? message() : message);
  } catch (e) {
    return { status: 200, json: { ok: true, ...(extra?.() ?? {}), warning: `saved, but the git audit commit failed: ${msg(e)}` } };
  }
  return { status: 200, json: { ok: true, ...(extra?.() ?? {}) } };
}

export function postMove(
  id: string,
  body: { status?: string; expectedVersion?: number; leaseToken?: string; force?: boolean },
  ctx?: RequestContext
): ApiResult {
  const status = String(body.status ?? "");
  return mutate(
    () => runMove(id, status, { expectedVersion: body.expectedVersion, ctx, leaseToken: body.leaseToken, force: body.force }),
    `aiqa: move ${id} -> ${status}`
  );
}

// Destructive delete, mirroring `aiqa delete <id> [--cascade]`: same deleteTask core call, same
// commit-message convention, same two-phase error handling as postMove etc. (deleteTask throws
// "Task not found: <id>" -> 404, "Cannot delete <id>: it has N child task(s)..." -> 400). Validates
// the id up front like the GET handlers do, and returns the deleted ids in the success json.
export function deleteTaskApi(id: string, body: { cascade?: boolean }, ctx?: RequestContext): ApiResult {
  if (!TASK_ID_PATTERN.test(id)) return { status: 400, json: { error: `Invalid task id: ${id}` } };
  let deleted: string[] = [];
  const result = mutate(
    () => { deleted = deleteTask(id, { cascade: body.cascade === true, ctx }); },
    `aiqa: delete ${id}`,
    () => ({ deleted }),
  );
  return result.status === 403 ? { status: 404, json: { error: `Task not found: ${id}` } } : result;
}

// Destructive whole-project delete, mirroring `aiqa project delete <name> --yes`: same deleteProject
// core call, same commit-message convention, same two-phase error handling as the task mutations
// (deleteProject throws "Project not found: <name>" -> 404 via mutate). Returns the deleted task
// count in the success json.
export function deleteProjectApi(name: string, ctx?: RequestContext): ApiResult {
  let deletedTasks = 0;
  return mutate(
    () => { deletedTasks = deleteProject(name, ctx).deletedTasks; },
    `aiqa: delete project ${name}`,
    () => ({ deletedTasks }),
  );
}

export function postComment(id: string, body: { text?: string }, ctx?: RequestContext): ApiResult {
  const text = String(body.text ?? "");
  return mutate(() => runComment(id, text, ctx), `aiqa: comment ${id}`);
}

export function postResult(id: string, result: "pass" | "fail", body: { note?: string }, ctx?: RequestContext): ApiResult {
  const note = String(body.note ?? "");
  if (result === "pass") return mutate(() => runPass(id, note, ctx), `aiqa: pass ${id}`);
  return mutate(() => runFail(id, note, undefined, ctx), `aiqa: fail ${id}`);
}

// FIX M8: `ctx` is threaded through here the same way as postMove. runDone()'s DoD lease gate
// (activeLeaseProblems, src/core/store.ts) is deliberately ownership-blind (it blocks on ANY active
// lease, including the caller's own), so ctx is used only for the in-transaction zone recheck.
export function postDone(id: string, ctx?: RequestContext): ApiResult {
  return mutate(() => runDone(id, ctx), `aiqa: done ${id}`);
}

export function postPriority(id: string, body: { rank?: number; top?: boolean; bottom?: boolean }, ctx?: RequestContext): ApiResult {
  return mutate(() => runPriority(id, body, ctx), `aiqa: priority ${id}`);
}

export function postNewTask(body: {
  type?: string; project?: string; title?: string; description?: string;
  risk?: string; regressionRequired?: boolean; parentId?: string; role?: string;
  dupReuse?: string; dupRelated?: string; dupNew?: boolean; noDupCheck?: boolean;
}, ctx?: RequestContext): ApiResult {
  const type = body.type ?? "";
  // Phase 10: validated against the ONE task-kind table (src/core/workflow.ts's TASK_KINDS,
  // re-exported through ./core/task) instead of a locally re-declared three-element array, and the
  // error text is generated from that same list -- a widened vocabulary can't leave this endpoint
  // rejecting kinds the CLI accepts, nor telling the caller about three kinds when eleven are legal.
  if (!isValidTaskKind(type)) {
    return { status: 400, json: { error: `type must be one of: ${TASK_KINDS.join(", ")}` } };
  }
  let id: string;
  const result = mutate(
    () => {
      id = runNew(type, {
        project: body.project ?? "",
        title: body.title ?? "",
        description: body.description ?? "",
        risk: typeof body.risk === "string" && body.risk ? body.risk : "medium",
        "regression-required": body.regressionRequired === true,
        // Passed straight into the same runNew(--parent/--role) path the CLI uses — omitted
        // entirely (rather than sent as "") when absent, so runNew's own undefined-vs-empty
        // handling (e.g. --parent cannot combine with --role epic) matches the CLI exactly.
        ...(typeof body.role === "string" && body.role ? { role: body.role } : {}),
        ...(typeof body.parentId === "string" && body.parentId ? { parent: body.parentId } : {}),
        ...dupFlagsFromBody(body),
      }, ctx);
    },
    () => (typeof body.dupReuse === "string" && body.dupReuse === id ? `aiqa: comment ${id} (dup reuse)` : `aiqa: new ${id}`),
    () => ({ id, ...(typeof body.dupReuse === "string" && body.dupReuse === id ? { reused: true } : {}) }),
  );
  // A reuse creates nothing, so it stays 200 instead of 201.
  if (result.status === 200 && !(result.json as { reused?: boolean }).reused && result.json && typeof result.json === "object" && !("warning" in result.json)) {
    return { ...result, status: 201 };
  }
  return result;
}

// Mirrors cli.ts's `aiqa link` handling exactly: {parentId: null} maps to runLink's --detach path,
// {parentId: "QA-..."} maps to its --parent path, and the commit message convention matches
// commitOrWarn's for each case in cli.ts.
export function postSetParent(id: string, body: { parentId?: string | null }, ctx?: RequestContext): ApiResult {
  if (!Object.prototype.hasOwnProperty.call(body, "parentId")) {
    return { status: 400, json: { error: "parentId is required (a task id, or null to clear the parent)" } };
  }
  if (body.parentId === null) {
    return mutate(() => runLink(id, { detach: true }, ctx), `aiqa: link ${id} --detach`);
  }
  const parentId = body.parentId;
  if (typeof parentId !== "string" || !parentId.trim()) {
    return { status: 400, json: { error: "parentId must be a non-empty string, or null to clear the parent" } };
  }
  return mutate(() => runLink(id, { parentId }, ctx), `aiqa: link ${id} --parent ${parentId}`);
}

export function postCheck(id: string, body: { section?: string; index?: number }, ctx?: RequestContext): ApiResult {
  const section = String(body.section ?? "");
  const index = Number(body.index);
  if (!isCheckSection(section)) return { status: 400, json: { error: "section must be one of: acceptance, test-plan" } };
  if (!Number.isInteger(index) || index < 0) return { status: 400, json: { error: "index must be a non-negative integer" } };
  return mutate(() => runCheck(id, section, index, ctx), `aiqa: check ${id}`);
}

export function postAddCriterion(id: string, body: { text?: string }, ctx?: RequestContext): ApiResult {
  const text = String(body.text ?? "");
  return mutate(() => runAddCriterion(id, text, ctx), `aiqa: add criterion to ${id}`);
}

export function postAddTestPlanItem(id: string, body: { text?: string }, ctx?: RequestContext): ApiResult {
  const text = String(body.text ?? "");
  return mutate(() => runAddTestPlanItem(id, text, ctx), `aiqa: add test-plan item to ${id}`);
}

export function postAddRegression(id: string, body: { mode?: string; command?: string; expected?: string; title?: string }, ctx?: RequestContext): ApiResult {
  const flags: Record<string, string | boolean> = { manual: body.mode === "manual" };
  if (typeof body.command === "string") flags.command = body.command;
  if (typeof body.expected === "string") flags.expected = body.expected;
  if (typeof body.title === "string") flags.title = body.title;
  return mutate(() => { runRegressionAdd(id, flags, ctx); }, `aiqa: add regression to ${id}`);
}

export function postAddEvidence(id: string, png: Buffer, caption?: string, ctx?: RequestContext): ApiResult {
  return mutate(() => { attachEvidencePng(id, png, caption, ctx); }, `aiqa: attach evidence to ${id}`);
}

// Mirrors `aiqa papercut list`: same runPapercutList call, same --status validation the CLI's
// papercut handler runs before calling it.
export function getPapercuts(status?: string, project?: string, category?: string): ApiResult {
  if (status !== undefined && !isValidPapercutStatus(status)) {
    return { status: 400, json: { error: `status must be one of: ${PAPERCUT_STATUSES.join(", ")}` } };
  }
  if (category !== undefined && !isValidPapercutCategory(category)) {
    return { status: 400, json: { error: `category must be one of: ${PAPERCUT_CATEGORIES.join(", ")}` } };
  }
  const list = runPapercutList({ status, project, category });
  return { status: 200, json: { papercuts: list } };
}

// Mirrors `aiqa papercut resolve <id> [--reason <r>]` exactly: same runPapercutResolve call, same
// commit-message convention as commitOrWarn(`aiqa: papercut resolve ${id}`) in cli.ts.
export function postPapercutResolve(id: string, body: { reason?: string }, ctx?: RequestContext): ApiResult {
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  return mutate(() => runPapercutResolve(id, reason, ctx), `aiqa: papercut resolve ${id}`);
}

// Mirrors `aiqa papercut ignore <id> [--reason <r>]` exactly, like postPapercutResolve.
export function postPapercutIgnore(id: string, body: { reason?: string }, ctx?: RequestContext): ApiResult {
  const reason = typeof body.reason === "string" ? body.reason : undefined;
  return mutate(() => runPapercutIgnore(id, reason, ctx), `aiqa: papercut ignore ${id}`);
}

// Mirrors `aiqa papercut promote <id> [--type <bug|feature>] [--title <t>]` exactly: same
// runPapercutPromote call, same commit-message convention as cli.ts's
// `aiqa: papercut promote ${id} -> ${newTaskId}`.
export function postPapercutPromote(id: string, body: { type?: string; title?: string }, ctx?: RequestContext): ApiResult {
  const type = body.type;
  if (type !== undefined && type !== "bug" && type !== "feature") {
    return { status: 400, json: { error: "type must be one of: bug, feature" } };
  }
  const title = typeof body.title === "string" ? body.title : undefined;
  let newTaskId: string;
  return mutate(
    () => { newTaskId = runPapercutPromote(id, { type, title }, ctx); },
    () => `aiqa: papercut promote ${id} -> ${newTaskId}`,
    () => ({ id: newTaskId }),
  );
}
