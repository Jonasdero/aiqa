import type { BoardData, TaskSummary } from "../api";
import { cardHtml, STATUSES, statusColorVar, statusLabel } from "../util";

export type BoardSelection = { col: number; row: number } | null;

export type SortKey = "priority" | "updated" | "created" | "risk";

// Risk severity, most-severe first: high > regulated > medium > low. Unknown risks sort last.
const RISK_RANK: Record<string, number> = { high: 0, regulated: 1, medium: 2, low: 3 };

// Age (in days) past which a done task is considered "old" and eligible to be hidden by the
// topbar's Hide-old-done toggle. Purely a display concern — no data is ever changed.
export const DONE_STALE_DAYS = 14;

// True iff `task` is done AND was last updated more than `days` ago relative to `nowMs`. Pure and
// clock-injected (nowMs passed in) so it's unit-testable. An unparseable updated_at is treated as
// NOT stale — better to keep an oddly-dated card visible than to hide it on a parse quirk.
export function isStaleDone(
  task: { status: string; updated_at: string },
  nowMs: number,
  days: number = DONE_STALE_DAYS
): boolean {
  if (task.status !== "done") return false;
  const updated = Date.parse(task.updated_at);
  if (Number.isNaN(updated)) return false;
  return updated < nowMs - days * 86_400_000;
}

// Removes stale-done tasks from a list when `hideOldDone` is on. Returns the input array unchanged
// (same reference) when the flag is off, and never mutates the input in either case.
export function filterHiddenDone(tasks: TaskSummary[], hideOldDone: boolean, nowMs: number): TaskSummary[] {
  if (!hideOldDone) return tasks;
  return tasks.filter((t) => !isStaleDone(t, nowMs));
}

// Pure task sort — returns a NEW array and never mutates its input. Every branch breaks ties by id
// ascending so the order is stable and deterministic regardless of the engine's sort stability.
export function sortTasks(tasks: TaskSummary[], key: SortKey): TaskSummary[] {
  const byId = (a: TaskSummary, b: TaskSummary) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const copy = tasks.slice();
  switch (key) {
    case "updated":
      return copy.sort((a, b) => (a.updated_at < b.updated_at ? 1 : a.updated_at > b.updated_at ? -1 : byId(a, b)));
    case "created":
      return copy.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : byId(a, b)));
    case "risk":
      return copy.sort((a, b) => ((RISK_RANK[a.risk] ?? 99) - (RISK_RANK[b.risk] ?? 99)) || byId(a, b));
    case "priority":
    default:
      return copy.sort((a, b) => a.priority - b.priority || byId(a, b));
  }
}

// Every status, in canonical order, each with its tasks (possibly []) — the single source of truth
// for "what columns does the board show", shared between renderBoard (visuals) and main.ts's
// keyboard navigation so column indices always line up with what's on screen.
export function visualColumns(
  data: BoardData | null,
  sortKey: SortKey = "priority"
): { status: string; tasks: TaskSummary[] }[] {
  if (!data) return [];
  const byStatus = new Map(data.columns.map((c) => [c.status, c.tasks]));
  return STATUSES.map((status) => ({ status, tasks: sortTasks(byStatus.get(status) ?? [], sortKey) }));
}

// Every status renders as a column — even with zero tasks — so an empty lane still looks
// intentional (header + "No tasks" placeholder) rather than vanishing entirely. The API
// (getBoard) only returns non-empty columns (that contract is covered by an existing test), so we
// fill in the gaps here by status, in the canonical STATUSES order, rather than changing the API.
// `hiddenCounts` maps a status -> number of tasks the Hide-old-done toggle is currently suppressing
// in that column (only ever the done column). When non-zero it renders a subtle "(N hidden)" note
// in the column header so hidden tasks read as intentionally filtered rather than lost.
// A fully-materialized column (the live workspace's Backlog holds 486 cards -> 1148 `.card` nodes
// board-wide) both hurts render cost and turns the column into an unscrollable wall. Rendering is
// capped per column at this many cards; the rest sit behind a "show more" footer that reveals the
// whole column for that render (see `expanded` below) rather than incrementally paging.
export const COLUMN_CARD_CAP = 50;

// The single card that's ever in the board's Tab order (tabindex="0" -- every other card is -1;
// see cardHtml's tabbable option). Reuses `selected` (the h/j/k/l cursor) as the source of truth
// when it's still valid; a null or now-stale selection (pointing at a column/row that no longer
// has a card -- e.g. after a poll reshuffled the board) falls back to the first card in the first
// non-empty column, never a hidden 0/0 that might not exist. Returns null only when every column is
// empty -- there is no card anywhere to be tabbable.
export function resolveTabbablePosition(
  selected: BoardSelection,
  cols: { status: string; tasks: TaskSummary[] }[]
): { col: number; row: number } | null {
  if (selected && cols[selected.col]?.tasks[selected.row]) return selected;
  const ci = cols.findIndex((c) => c.tasks.length > 0);
  return ci === -1 ? null : { col: ci, row: 0 };
}

const SKELETON_COLUMN_COUNT = 5;

// The nav rail's active-state styling already names the current view, so a visible "Board" heading
// would be redundant chrome -- this exists purely so screen-reader users get the same "which view
// am I in" landmark a sighted user gets from the rail, per view (see also search/stats/projects).
const BOARD_HEADING = `<h1 class="visually-hidden">Board</h1>`;

function renderBoardSkeleton(): string {
  const cols = Array.from(
    { length: SKELETON_COLUMN_COUNT },
    () => `<div class="column board-skeleton">
        <div class="column-header"><span class="skeleton-bar" style="width:70%"></span></div>
        <div class="column-cards"><div class="skeleton-card"></div><div class="skeleton-card"></div></div>
      </div>`
  ).join("");
  return `${BOARD_HEADING}<div class="board">${cols}</div>`;
}

export function renderBoard(
  data: BoardData | null,
  selected: BoardSelection,
  collapsed: Set<string>,
  sortKey: SortKey = "priority",
  hiddenCounts: Record<string, number> = {},
  expanded: Set<string> = new Set()
): string {
  // `board === null` means the first board fetch hasn't resolved yet -- distinct from a real,
  // loaded board that just has zero tasks in it. These used to render the exact same "No tasks
  // yet" message, so every user's first paint (however many thousand tasks they actually have)
  // claimed there were none. A handful of empty skeleton columns is enough to say "loading" without
  // building real virtualization for it.
  if (!data) return renderBoardSkeleton();
  if (data.columns.length === 0) {
    return `${BOARD_HEADING}<div class="empty-state">No tasks yet. Create one with <span class="mono">aiqa new</span>.</div>`;
  }
  const cols = visualColumns(data, sortKey);
  const tabbablePos = resolveTabbablePosition(selected, cols);
  const renderedCols = cols.map(({ status, tasks }, ci) => {
    const isCollapsed = collapsed.has(status);
    const hidden = hiddenCounts[status] ?? 0;
    const capped = !expanded.has(status) && tasks.length > COLUMN_CARD_CAP;
    const visibleTasks = capped ? tasks.slice(0, COLUMN_CARD_CAP) : tasks;
    const cards = visibleTasks
      .map((t, ri) =>
        cardHtml(t, {
          selected: selected?.col === ci && selected?.row === ri,
          draggable: true,
          tabbable: tabbablePos?.col === ci && tabbablePos?.row === ri,
        })
      )
      .join("");
    const showMore = capped
      ? `<button class="column-show-more" data-action="show-more-column" data-status="${status}">Show ${tasks.length - COLUMN_CARD_CAP} more</button>`
      : "";
    return `
      <div class="column${isCollapsed ? " collapsed" : ""}" data-col="${ci}" data-status="${status}">
        <div class="column-header" data-action="toggle-column" data-status="${status}">
          <span class="dot" style="background:${statusColorVar(status)}"></span>
          <span class="status-name">${statusLabel(status)}</span>
          <span class="count">${tasks.length}</span>
          ${hidden ? `<span class="count-hidden" title="${hidden} old done task${hidden === 1 ? "" : "s"} hidden">${hidden} hidden</span>` : ""}
        </div>
        <div class="column-cards" data-role="column-drop" data-status="${status}">${
          cards || `<div class="column-empty">No tasks</div>`
        }${showMore}</div>
      </div>`;
  }).join("");
  return `${BOARD_HEADING}<div class="board">${renderedCols}</div>`;
}
