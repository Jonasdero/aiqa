// Typed fetch client for the JSON API. Reads throw on non-2xx. Writes (the post* helpers) throw
// ONLY on non-2xx (carrying the server's `error` string) and otherwise resolve with the parsed 2xx
// body, including an optional `warning` — so the Task 6 two-phase success/warning contract survives
// to the caller: a 2xx (with or without `warning`) is always a success and must never be retried.

export type TaskSummary = {
  id: string; type: string; project: string; status: string; risk: string; priority: number;
  repo: string; branch: string; commit: string; pr: string; linear_id: string; github_issue: string;
  regression_required: string; created_at: string; updated_at: string; title: string;
  parent_id: string | null; role: string; childProgress: { done: number; total: number } | null;
};

export type LinkedTaskSummary = { id: string; title: string; status: string };

export type BoardData = {
  statuses: string[];
  columns: { status: string; tasks: TaskSummary[] }[];
  auditEnabled: boolean;
  projects: string[];
  // Optional (rather than required) so the many existing test fixtures that build a BoardData
  // literal without this field keep compiling — callers that care about the nudge badge set it
  // explicitly; render() below treats a missing value as 0 open papercuts.
  openPapercutCount?: number;
};

export type TaskDetail = {
  data: TaskSummary;
  body: string;
  title: string;
  evidence: string[];
  regressions: { id: string; taskId: string; title: string }[];
  parent: LinkedTaskSummary | null;
  children: LinkedTaskSummary[];
};

export type GitLogEntry = { hash: string; subject: string };
export type TaskGit = { enabled: false } | { enabled: true; log: GitLogEntry[]; diff: string };

export type StatsData = {
  total: number;
  byStatus: [string, number][];
  byProject: [string, number][];
  regressions: number;
  // Cross-tab of task counts per project per status (only count>0 cells; projects by total desc
  // then name; statuses in canonical order) and per-project open "needs attention" counts.
  byProjectStatus: [string, [string, number][]][];
  attention: [string, number][];
};

import type { Papercut } from "../../core/papercut";

export type DupCandidate = { candidateId: string; title: string; status: string; score: number };
// `candidates` is set for a 409 duplicate_candidates refusal of POST /api/tasks.
export class ApiError extends Error { candidates?: DupCandidate[] }

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  const json = await readJson(res);
  if (!res.ok) throw new ApiError((json as { error?: string })?.error ?? `Request failed: ${path}`);
  return json as T;
}

// Parses a document.cookie-shaped string ("a=1; b=2") and returns the CSRF token value, checking
// both possible cookie names session.ts's csrfCookieName() can issue depending on
// cfg.allowInsecureCookies (`__Host-aiqa_csrf` when cookies are Secure, `aiqa_csrf` otherwise) --
// the client has no way to know which one is active server-side, so both are checked. Exported (as
// opposed to only inlined into csrfCookieValue below) so tests can exercise the exact parsing logic
// the client uses without needing a DOM `document` global (unavailable in the Bun test runtime).
export function parseCsrfCookie(cookieHeader: string): string | null {
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === "__Host-aiqa_csrf" || key === "aiqa_csrf") return value;
  }
  return null;
}

function csrfCookieValue(): string | null {
  // In local mode neither cookie name is ever issued, so this returns null and mutatingFetch below
  // sends no X-Aiqa-Csrf header -- exactly today's behavior, zero change for local mode. The
  // typeof guard also covers the existing non-DOM Bun test environment (test/server/ui/api.test.ts),
  // which imports this module without a `document` global.
  if (typeof document === "undefined") return null;
  return parseCsrfCookie(document.cookie);
}

// Every write call site routes through here instead of bare fetch() so the CSRF double-submit
// header (see verifyCsrf in src/server/session.ts) always accompanies a mutating request when a
// CSRF cookie is present. Transparent to callers: same signature as fetch(path, init).
function mutatingFetch(path: string, init: RequestInit): Promise<Response> {
  const csrf = csrfCookieValue();
  // Plain-object merge (not `new Headers(...)`) so every call site's headers stay a plain record --
  // matching what the existing test/server/ui/api.test.ts mock captures and asserts against.
  const headers: Record<string, string> = { ...(init.headers as Record<string, string> | undefined) };
  if (csrf) headers["X-Aiqa-Csrf"] = csrf;
  return fetch(path, { ...init, headers });
}

async function postJson<T>(path: string, body: unknown): Promise<T> {
  const res = await mutatingFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body ?? {}),
  });
  const json = await readJson(res);
  if (!res.ok) {
    const err = new ApiError((json as { error?: string })?.error ?? `Request failed: ${path}`);
    const { code, candidates } = (json ?? {}) as { code?: string; candidates?: DupCandidate[] };
    if (code === "duplicate_candidates" && Array.isArray(candidates)) err.candidates = candidates;
    throw err;
  }
  return json as T;
}

export function getBoard(project?: string): Promise<BoardData> {
  return getJson(`/api/board${project ? `?project=${encodeURIComponent(project)}` : ""}`);
}
export function getTask(id: string): Promise<TaskDetail> {
  return getJson(`/api/tasks/${encodeURIComponent(id)}`);
}
export function getTaskGit(id: string): Promise<TaskGit> {
  return getJson(`/api/tasks/${encodeURIComponent(id)}/git`);
}
export function search(q: string, project?: string): Promise<{ term: string; results: TaskSummary[] }> {
  const params = new URLSearchParams({ q });
  if (project) params.set("project", project);
  return getJson(`/api/search?${params.toString()}`);
}
export function getStats(project?: string): Promise<StatsData> {
  return getJson(`/api/stats${project ? `?project=${encodeURIComponent(project)}` : ""}`);
}
export function getPapercuts(status: string, project?: string): Promise<{ papercuts: Papercut[] }> {
  const params = new URLSearchParams({ status });
  if (project) params.set("project", project);
  return getJson(`/api/papercuts?${params.toString()}`);
}
export type LedgerEvent = { id: number; at: string; command: string; taskId: string | null; detail: Record<string, unknown>; actor: string };

// The newest ledger events, newest first. Reads at most `pages` pages of 100 from the v1 API.
export async function getEvents(pages = 3): Promise<LedgerEvent[]> {
  const events: LedgerEvent[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < pages; page++) {
    const res: { events: LedgerEvent[]; nextCursor: string | null } = await getJson(
      `/api/v1/events?order=desc&limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`
    );
    events.push(...res.events);
    cursor = res.nextCursor;
    if (!cursor) break;
  }
  return events;
}
export function evidenceUrl(id: string, file: string): string {
  return `/api/evidence/${encodeURIComponent(id)}/${encodeURIComponent(file)}`;
}

export type MutationResult = { ok: true; warning?: string };
export type NewTaskResult = { ok: true; id: string; reused?: boolean; warning?: string };

export function postNewTask(fields: {
  type: string; project: string; title: string; description: string;
  risk: string; regressionRequired: boolean; parentId?: string; role?: string;
  dupReuse?: string; dupRelated?: string; dupNew?: boolean;
}): Promise<NewTaskResult> {
  return postJson("/api/tasks", fields);
}

// {parentId: null} clears the parent (aiqa link --detach); {parentId: "QA-..."} links to it
// (aiqa link --parent) — see postSetParent in src/server/api.ts, wired through /api/tasks/:id/parent.
export function postSetParent(id: string, parentId: string | null): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/parent`, { parentId });
}

// DELETE /api/tasks/:id — cascade goes on the query string (?cascade=1), matching the server route
// which reads it from the query, not a JSON body. Resolves with the deleted ids on 2xx; throws the
// server's error string on non-2xx (e.g. the "has N child task(s)" 400 the caller offers to retry
// with cascade).
export type DeleteResult = MutationResult & { deleted?: string[] };
export function deleteTask(id: string, cascade = false): Promise<DeleteResult> {
  const qs = cascade ? "?cascade=1" : "";
  return mutatingFetch(`/api/tasks/${encodeURIComponent(id)}${qs}`, { method: "DELETE" }).then(async (res) => {
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError((json as { error?: string })?.error ?? "Request failed");
    return json as DeleteResult;
  });
}

// DELETE /api/projects/:name — deletes a whole project and all of its tasks. Resolves with the
// deleted task count on 2xx; throws the server's error string on non-2xx (e.g. the 404 for an
// unknown project). Consistent with the deleteTask client helper above.
export type DeleteProjectResult = MutationResult & { deletedTasks?: number };
export function deleteProject(name: string): Promise<DeleteProjectResult> {
  return mutatingFetch(`/api/projects/${encodeURIComponent(name)}`, { method: "DELETE" }).then(async (res) => {
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError((json as { error?: string })?.error ?? "Request failed");
    return json as DeleteProjectResult;
  });
}

export function postPapercutAction(id: string, action: "resolve" | "ignore", reason?: string): Promise<MutationResult> {
  return postJson(`/api/papercuts/${encodeURIComponent(id)}/${action}`, reason ? { reason } : {});
}
export function postPapercutPromote(id: string, type: "bug" | "feature"): Promise<MutationResult & { id: string }> {
  return postJson(`/api/papercuts/${encodeURIComponent(id)}/promote`, { type });
}

export function postMove(id: string, status: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/move`, { status });
}
export function postComment(id: string, text: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/comment`, { text });
}
export function postPass(id: string, note: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/pass`, { note });
}
export function postFail(id: string, note: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/fail`, { note });
}
export function postDone(id: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/done`, {});
}
export function postPriority(id: string, body: { rank?: number; top?: boolean; bottom?: boolean }): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/priority`, body);
}
export function postCheck(id: string, section: "acceptance" | "test-plan", index: number): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/check`, { section, index });
}
export function postAddCriterion(id: string, text: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/criteria`, { text });
}
export function postAddTestPlanItem(id: string, text: string): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/testplan`, { text });
}
export function postAddRegression(id: string, fields: { mode: string; command: string; expected: string; title: string }): Promise<MutationResult> {
  return postJson(`/api/tasks/${encodeURIComponent(id)}/regression`, fields);
}
export function postAddEvidence(id: string, png: ArrayBuffer, caption?: string): Promise<MutationResult> {
  const qs = caption ? `?caption=${encodeURIComponent(caption)}` : "";
  return mutatingFetch(`/api/tasks/${encodeURIComponent(id)}/evidence${qs}`, {
    method: "POST",
    headers: { "content-type": "image/png" },
    body: png,
  }).then(async (res) => {
    const text = await res.text();
    const json = text ? JSON.parse(text) : null;
    if (!res.ok) throw new ApiError((json as { error?: string })?.error ?? "Request failed");
    return json as MutationResult;
  });
}
