// Epic swimlane grouping for the board — an additive alternative layout to renderBoard's flat
// columns. Everything here is derived CLIENT-SIDE from the same board data the flat board uses; the
// server/API are untouched. groupIntoLanes is a pure, unit-tested transform; renderEpicBoard turns
// the lanes into a single CSS grid so status columns stay aligned across every lane and the whole
// thing scrolls horizontally as one unit.

import type { TaskSummary } from "../api";
import { cardHtml, escapeHtml, icon, statusColorVar, statusLabel } from "../util";
import { sortTasks, type BoardSelection, type SortKey } from "./board";

// Lane id used for tasks with no epic/parent — always rendered last.
export const NO_EPIC_LANE = "__none__";

export type Lane = {
  id: string;
  epic: TaskSummary | null;
  title: string;
  // progress is computed from the lane's OWN visible member children only (see groupIntoLanes) —
  // NOT from an epic's server-side childProgress, so it always reflects exactly what's on screen
  // under the current project filter. null when the lane has no children yet.
  progress: { done: number; total: number; pct: number } | null;
  cellsByStatus: Record<string, TaskSummary[]>;
};

// Groups tasks into epic swimlanes. Pure — never mutates its input.
//
// Rules:
//  - A task with role==="epic" DEFINES a lane (keyed by its own id) and is the lane header, never a
//    card placed in a cell.
//  - A task with a parent_id belongs to lane `parent_id`.
//  - Any other task belongs to the special lane `"__none__"` ("No epic").
//  - A lane exists for every epic present AND every parent_id referenced by a child. If a child's
//    parent is present in view as a role==="epic" task, the lane uses that epic's title/summary;
//    otherwise the lane is created with epic:null and title = the parent id, so siblings still group.
//  - progress is from the lane's visible member children: total = children in the lane, done = those
//    with status "done", pct = round(done/total*100); null when total is 0.
//  - Order: epic/parent lanes first, by epic priority ascending then id (epic:null lanes sort after
//    those with a known priority); the "__none__" lane is ALWAYS last.
export function groupIntoLanes(tasks: TaskSummary[], sortKey: SortKey): Lane[] {
  type Entry = { epic: TaskSummary | null; title: string; members: TaskSummary[] };
  const lanes = new Map<string, Entry>();
  const ensure = (id: string): Entry => {
    let e = lanes.get(id);
    if (!e) {
      e = { epic: null, title: id === NO_EPIC_LANE ? "No epic" : id, members: [] };
      lanes.set(id, e);
    }
    return e;
  };

  // First pass: register every epic as a lane definition (header), even those with no children yet.
  for (const t of tasks) {
    if (t.role === "epic") {
      const e = ensure(t.id);
      e.epic = t;
      e.title = t.title;
    }
  }
  // Second pass: place non-epic tasks as members of their lane.
  for (const t of tasks) {
    if (t.role === "epic") continue; // epics are headers, not cards
    ensure(t.parent_id ?? NO_EPIC_LANE).members.push(t);
  }

  const build = (id: string, e: Entry): Lane => {
    const cellsByStatus: Record<string, TaskSummary[]> = {};
    for (const t of e.members) (cellsByStatus[t.status] ??= []).push(t);
    for (const status of Object.keys(cellsByStatus)) {
      cellsByStatus[status] = sortTasks(cellsByStatus[status], sortKey);
    }
    const total = e.members.length;
    const progress =
      total === 0
        ? null
        : (() => {
            const done = e.members.filter((t) => t.status === "done").length;
            return { done, total, pct: Math.round((done / total) * 100) };
          })();
    return { id, epic: e.epic, title: e.title, progress, cellsByStatus };
  };

  const epicLanes: Lane[] = [];
  let noneLane: Lane | null = null;
  for (const [id, e] of lanes) {
    if (id === NO_EPIC_LANE) noneLane = build(id, e);
    else epicLanes.push(build(id, e));
  }
  epicLanes.sort((a, b) => {
    const pa = a.epic ? a.epic.priority : Number.POSITIVE_INFINITY;
    const pb = b.epic ? b.epic.priority : Number.POSITIVE_INFINITY;
    return pa - pb || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  });
  return noneLane ? [...epicLanes, noneLane] : epicLanes;
}

// Inline progress bar + "done/total · NN%" label for a lane header. Reuses the .card-epic-progress
// visual language (sibling .lane-progress* classes styled consistently in styles.css).
function laneProgressHtml(progress: Lane["progress"]): string {
  if (!progress) return `<span class="lane-progress-empty">no children</span>`;
  return `
    <span class="lane-progress" title="${progress.done} of ${progress.total} children done">
      <span class="lane-progress-bar"><span class="lane-progress-fill" style="width:${progress.pct}%"></span></span>
      <span class="lane-progress-label">${progress.done}/${progress.total} · ${progress.pct}%</span>
    </span>`;
}

// Renders the epic swimlane board: a single CSS grid (one column per status) so columns line up
// across every lane. A top status-header row, then per lane a full-width header (title + progress +
// optional epic status chip + collapse toggle) followed by one drop-zone cell per status. A
// collapsed lane renders only its header.
//
// selected is accepted for signature parity with renderBoard but not applied: keyboard board-nav is
// disabled in epic mode (see main.ts), so there is no selected card to highlight here.
export function renderEpicBoard(
  lanes: Lane[],
  statuses: string[],
  collapsedLanes: Set<string>,
  _selected: BoardSelection = null
): string {
  if (lanes.length === 0) {
    return `<div class="empty-state">No tasks yet. Create one with <span class="mono">aiqa new</span>.</div>`;
  }
  const cols = statuses;

  const totals = new Map<string, number>();
  for (const lane of lanes) {
    for (const status of cols) totals.set(status, (totals.get(status) ?? 0) + (lane.cellsByStatus[status]?.length ?? 0));
  }

  // Status header cells are emitted as direct grid children (not wrapped) so they line up exactly
  // with each lane's per-status cells below in the single shared grid.
  const statusRow = cols
    .map(
      (status) => `
      <div class="epic-col-head">
        <span class="dot" style="background:${statusColorVar(status)}"></span>
        <span class="status-name">${statusLabel(status)}</span>
        <span class="count">${totals.get(status) ?? 0}</span>
      </div>`
    )
    .join("");

  const laneRows = lanes
    .map((lane) => {
      const isCollapsed = collapsedLanes.has(lane.id);
      const epicChip = lane.epic
        ? `<span class="lane-epic-status"><span class="dot" style="background:${statusColorVar(lane.epic.status)}"></span>${statusLabel(lane.epic.status)}</span>`
        : "";
      // The inner wrapper is sticky-left (see styles.css) so the epic title/progress stay visible
      // while the lane grid scrolls horizontally, even though the header band spans all columns.
      const header = `
        <div class="epic-lane-header${isCollapsed ? " collapsed" : ""}" data-action="toggle-lane" data-lane="${escapeHtml(lane.id)}">
          <div class="epic-lane-header-inner">
            <span class="lane-caret${isCollapsed ? "" : " open"}">${icon("chev")}</span>
            <span class="lane-title">${escapeHtml(lane.title)}</span>
            ${epicChip}
            ${laneProgressHtml(lane.progress)}
          </div>
        </div>`;
      if (isCollapsed) return header;
      // ponytail: drag reparenting (dropping a card into another lane to change its epic) is a
      // future add — for now a drop into a lane's cell only changes STATUS, keeping its epic.
      const cells = cols
        .map((status) => {
          const cards = (lane.cellsByStatus[status] ?? []).map((t) => cardHtml(t, { draggable: true })).join("");
          return `<div class="column-cards epic-cell" data-role="column-drop" data-status="${status}">${cards}</div>`;
        })
        .join("");
      return header + cells;
    })
    .join("");

  return `<div class="epic-board" style="--epic-cols:${cols.length}">${statusRow}${laneRows}</div>`;
}
