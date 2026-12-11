import type { TaskSummary } from "../api";
import { age, escapeHtml, riskLabel, typeLabel } from "../util";
import { sortTasks } from "./board";

// The list pane of Inbox and Backlog: groups of task rows. The row that is open in the task sheet
// carries aria-current.

export type QueueGroup = { key: string; label: string; tasks: TaskSummary[]; cleared?: boolean };

// A task that waits this long gets the warning colour.
const OLD_AFTER_DAYS = 7;
// A group shows this many rows until the user asks for the rest (a backlog can hold hundreds).
export const GROUP_ROW_CAP = 50;

const longestWaitFirst = (a: TaskSummary, b: TaskSummary) =>
  a.updated_at < b.updated_at ? -1 : a.updated_at > b.updated_at ? 1 : a.id < b.id ? -1 : 1;

// What waits for the human: tasks to test, tasks to review, blocked tasks. Tasks closed today stay
// visible in a last group so that the user sees the result of the session.
export function inboxGroups(tasks: TaskSummary[], nowMs: number): QueueGroup[] {
  const withStatus = (status: string) => tasks.filter((t) => t.status === status).sort(longestWaitFirst);
  const dayStart = new Date(nowMs).setHours(0, 0, 0, 0);
  const cleared = tasks
    .filter((t) => t.status === "done" && Date.parse(t.updated_at) >= dayStart)
    .sort(longestWaitFirst)
    .reverse();
  return [
    { key: "test", label: "To test", tasks: withStatus("ready_for_manual_test") },
    { key: "review", label: "To review", tasks: withStatus("ready_for_final_review") },
    { key: "blocked", label: "Blocked", tasks: withStatus("blocked") },
    { key: "cleared", label: "Cleared today", tasks: cleared, cleared: true },
  ].filter((g) => g.tasks.length > 0);
}

// The backlog, one group for each project, top priority first.
export function backlogGroups(tasks: TaskSummary[]): QueueGroup[] {
  const byProject = new Map<string, TaskSummary[]>();
  for (const t of tasks) {
    if (t.status !== "backlog") continue;
    const list = byProject.get(t.project);
    if (list) list.push(t);
    else byProject.set(t.project, [t]);
  }
  return [...byProject.keys()].sort().map((p) => ({ key: p, label: p, tasks: sortTasks(byProject.get(p)!, "priority") }));
}

const expandKey = (group: QueueGroup) => `queue:${group.key}`;

function visibleTasks(group: QueueGroup, expanded: Set<string>): TaskSummary[] {
  return expanded.has(expandKey(group)) ? group.tasks : group.tasks.slice(0, GROUP_ROW_CAP);
}

// The ids of the rows on screen, top to bottom: the order that J and K walk.
export function queueIds(groups: QueueGroup[], expanded: Set<string>): string[] {
  return groups.flatMap((g) => visibleTasks(g, expanded).map((t) => t.id));
}

// The task to open after `currentId` got its verdict: the next row that still waits, else the one
// before it, else none.
export function nextAfterVerdict(groups: QueueGroup[], expanded: Set<string>, currentId: string): string | null {
  const ids = queueIds(groups.filter((g) => !g.cleared), expanded);
  const at = ids.indexOf(currentId);
  if (at === -1) return ids[0] ?? null;
  return ids[at + 1] ?? ids[at - 1] ?? null;
}

function rowHtml(t: TaskSummary, opts: { selected: boolean; cleared: boolean; showProject: boolean; stampedId: string | null; nowMs: number }): string {
  const waited = age(t.updated_at, opts.nowMs);
  const risk = riskLabel(t.risk);
  const meta = [
    opts.showProject ? escapeHtml(t.project) : "",
    typeLabel(t.type),
    risk ? `<span class="risk">${risk}</span>` : "",
    t.role === "epic" && t.childProgress && t.childProgress.total > 0 ? `${t.childProgress.done} of ${t.childProgress.total} subtasks` : "",
    opts.cleared ? `${waited.long === "just now" ? waited.long : `${waited.long} ago`}` : "",
  ].filter(Boolean).join(` <span class="sep">·</span> `);
  const side = opts.cleared
    ? `<span class="stamp${opts.stampedId === t.id ? " fresh" : ""}">DONE</span>`
    : `<span class="age${waited.days >= OLD_AFTER_DAYS ? " old" : ""}" title="Last change: ${escapeHtml(t.updated_at)}">${waited.short}</span>`;
  return `<button class="row${opts.cleared ? " cleared" : ""}" data-action="open-task" data-id="${escapeHtml(t.id)}"${opts.selected ? ` aria-current="true"` : ""}>
      <span class="t">${escapeHtml(t.title)}</span>${side}
      <span class="m">${meta}</span>
    </button>`;
}

const SKELETON = `<div class="rows" aria-busy="true">${`<div class="row-skeleton"><span class="skeleton-bar"></span><span class="skeleton-bar short"></span></div>`.repeat(6)}</div>`;

export function renderQueue(o: {
  title: string;
  summary: string;
  // null while the first board load runs.
  groups: QueueGroup[] | null;
  selectedId: string | null;
  expanded: Set<string>;
  showProject: boolean;
  // Keyboard hint on the first group header.
  hint: string;
  emptyText: string;
  // The first board load failed. The page polls, so the list fills in when the server answers.
  failed?: boolean;
  stampedId: string | null;
  nowMs: number;
}): string {
  const head = `<div class="list-head"><h1>${escapeHtml(o.title)}</h1><p>${escapeHtml(o.summary)}</p></div>`;
  if (!o.groups) {
    const body = o.failed ? `<div class="rows"><p class="queue-empty">The tasks did not load. The page tries again by itself.</p></div>` : SKELETON;
    return `<section class="list" aria-label="${escapeHtml(o.title)}">${head}${body}</section>`;
  }
  if (o.groups.length === 0) {
    return `<section class="list" aria-label="${escapeHtml(o.title)}">${head}<div class="rows"><p class="queue-empty">${escapeHtml(o.emptyText)}</p></div></section>`;
  }
  const groups = o.groups
    .map((g, gi) => {
      const rows = visibleTasks(g, o.expanded)
        .map((t) => rowHtml(t, { selected: t.id === o.selectedId, cleared: g.cleared === true, showProject: o.showProject, stampedId: o.stampedId, nowMs: o.nowMs }))
        .join("");
      const rest = g.tasks.length - GROUP_ROW_CAP;
      const more =
        rest > 0 && !o.expanded.has(expandKey(g))
          ? `<button class="show-more" data-action="show-more-column" data-status="${escapeHtml(expandKey(g))}">Show ${rest} more</button>`
          : "";
      return `<h2 class="group">${escapeHtml(g.label)} <span class="c">${g.tasks.length}</span>${gi === 0 ? `<span class="hint">${o.hint}</span>` : ""}</h2>${rows}${more}`;
    })
    .join("");
  return `<section class="list" aria-label="${escapeHtml(o.title)}">${head}<div class="rows" data-scroll="queue">${groups}</div></section>`;
}
