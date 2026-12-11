import * as api from "./api";
import { ApiError } from "./api";
import type { BoardData, DupCandidate, LedgerEvent, StatsData, TaskDetail, TaskGit, TaskSummary } from "./api";
import { filterHiddenDone, renderBoard, visualColumns, type BoardSelection, type SortKey } from "./views/board";
import { groupIntoLanes, renderEpicBoard } from "./views/epicboard";
import { bannerHtml, renderDetail, type Banner, type SubtaskDraft } from "./views/detail";
import { backlogGroups, inboxGroups, nextAfterVerdict, queueIds, renderQueue, type QueueGroup } from "./views/queue";
import { renderSidebar, type SidebarView } from "./views/sidebar";
import { activityItems, parseSeenMarker, renderActivity, type ActivityFilter, type ActivityItem, type SeenMarker } from "./views/activity";
import { renderSearch } from "./views/search";
import { filterPaletteItems, renderPalette } from "./views/palette";
import { renderStats } from "./views/stats";
import { renderProjects } from "./views/projects";
import { DEFAULT_PAPERCUT_FILTERS, renderPapercuts, type PapercutFilters } from "./views/papercuts";
import type { Papercut } from "../../core/papercut";
import { renderHelp } from "./views/help";
import { NEW_PROJECT_SENTINEL, NEW_TASK_DEFAULTS, renderNewTask, resolveNewTaskType, type NewTaskForm } from "./views/newtask";
import { age, cardHtml, moveTargetStatuses } from "./util";
import { installDragAndDrop, nextBoardSelection, resolveDropAction, dropAnnouncementText } from "./dragdrop";
import { shouldNudgeOnPapercuts } from "../../core/papercut";
import {
  closePalette as paletteClose,
  openPalette as paletteOpenImpl,
  handlePaletteKeydown,
  wirePaletteInput,
  type PaletteHost,
} from "./palette-controller";

// Re-exported so test/server/ui/main.test.ts (and any other consumer expecting these on main.ts)
// keeps working unchanged — the implementations now live in their own extracted modules.
export { resolveDropAction, nextBoardSelection, dropAnnouncementText };
// Re-exported so tests (and any consumer) can reach the sort helper/type via main.ts, matching the
// pattern used for the drag-drop helpers above.
export { sortTasks } from "./views/board";
export type { SortKey } from "./views/board";
// Re-exported so tests reach the pure Hide-old-done helpers via main.ts, matching the sortTasks
// re-export pattern above.
export { isStaleDone, filterHiddenDone, DONE_STALE_DAYS } from "./views/board";
// Re-exported so tests reach the pure epic-swimlane grouping helper via main.ts, matching the
// sortTasks re-export pattern above.
export { groupIntoLanes } from "./views/epicboard";
// Re-exported so tests reach the pure new-task Type->{type,role} mapping helper via main.ts,
// matching the re-export pattern above.
export { resolveNewTaskType } from "./views/newtask";

type ViewName = SidebarView;
// Inbox and Backlog show a list with the open task beside it. Every other view opens a task as a
// dialog over the view.
const isQueueView = (view: ViewName): boolean => view === "inbox" || view === "backlog";
type GroupBy = "none" | "epic";

type State = {
  view: ViewName;
  board: BoardData | null;
  boardSelected: BoardSelection;
  collapsedColumns: Set<string>;
  expandedColumns: Set<string>;
  projectFilter: string;
  sortKey: SortKey;
  groupBy: GroupBy;
  collapsedLanes: Set<string>;
  hideOldDone: boolean;
  searchTerm: string;
  searchResults: TaskSummary[] | null;
  stats: StatsData | null;
  papercuts: Papercut[] | null;
  papercutFilters: PapercutFilters;
  papercutExpanded: Set<string>;
  openTaskId: string | null;
  openTask: TaskDetail | null;
  openTaskGit: TaskGit | null;
  // Which of the sheet's disclosures are open ("history", "regression", "subtasks", "details").
  moreOpen: Set<string>;
  // True after a Fail without a note: the bar asks for one.
  noteHint: boolean;
  // The task that just got Done: its row plays the stamp once.
  stampedId: string | null;
  events: LedgerEvent[] | null;
  activityFilter: ActivityFilter;
  // The newest event the user saw on the last visit to Activity. Events after it count as new.
  seen: SeenMarker | null;
  movePopoverOpen: boolean;
  banner: Banner;
  busy: boolean;
  commentDraft: string;
  criterionDraft: string;
  testPlanDraft: string;
  regressionDraft: { mode: string; title: string; command: string; expected: string };
  subtaskDraft: SubtaskDraft;
  paletteOpen: boolean;
  paletteQuery: string;
  paletteActiveIndex: number;
  helpOpen: boolean;
  pendingGChord: boolean;
  newTaskOpen: boolean;
  newTaskForm: NewTaskForm;
  newTaskBanner: Banner;
  newTaskBusy: boolean;
  newTaskDup: DupCandidate[] | null;
  optimisticCheck: { section: string; index: number } | null;
};

// Exported so tests can seed/inspect client state around applyMutationEffects() without a real DOM
// (see test/server/ui/main.test.ts's stale-parent-progress coverage) — every other consumer in this
// module still just closes over it as before.
export const state: State = {
  view: "inbox",
  board: null,
  boardSelected: null,
  // Terminal statuses start collapsed so the board's limited horizontal width goes to the columns
  // that need day-to-day attention first — an operator can still expand any of these by clicking
  // its header, and the choice persists (saveUiPrefs/loadUiPrefs).
  collapsedColumns: new Set(["done", "blocked", "rolled_back", "archived"]),
  // Per-column "show all cards" overrides for the COLUMN_CARD_CAP cutoff — session-only (not
  // persisted): a column that's over the cap goes back to capped+footer on the next page load.
  expandedColumns: new Set<string>(),
  projectFilter: "",
  sortKey: "priority",
  groupBy: "none",
  collapsedLanes: new Set<string>(),
  hideOldDone: false,
  searchTerm: "",
  searchResults: null,
  stats: null,
  papercuts: null,
  papercutFilters: { ...DEFAULT_PAPERCUT_FILTERS },
  papercutExpanded: new Set<string>(),
  openTaskId: null,
  openTask: null,
  openTaskGit: null,
  moreOpen: new Set<string>(),
  noteHint: false,
  stampedId: null,
  events: null,
  activityFilter: "all",
  seen: null,
  movePopoverOpen: false,
  banner: null,
  busy: false,
  commentDraft: "",
  criterionDraft: "",
  testPlanDraft: "",
  regressionDraft: { mode: "manual", title: "", command: "", expected: "" },
  subtaskDraft: { mode: "new", title: "", existingId: "" },
  paletteOpen: false,
  paletteQuery: "",
  paletteActiveIndex: 0,
  helpOpen: false,
  pendingGChord: false,
  newTaskOpen: false,
  newTaskForm: { ...NEW_TASK_DEFAULTS },
  newTaskBanner: null,
  newTaskBusy: false,
  newTaskDup: null,
  optimisticCheck: null,
};

// Element that had focus immediately before the drawer/new-task modal opened — restored on close.
let focusBeforeDialog: HTMLElement | null = null;

// Exported (like `state`/`liveRegion` above) so tests can assert on render()'s actual output HTML.
export const root = document.querySelector<HTMLDivElement>("#app")!;

// A single persistent aria-live region, created once here (like `root` above) rather than as part
// of render()'s innerHTML rebuild -- a screen reader only reliably announces a live region's text
// CHANGING, not a node that's freshly inserted already carrying that text (which a full innerHTML
// rewrite would do on every render). Kept out of `root` entirely so render() never touches it.
export const liveRegion: HTMLElement = document.createElement("div");
liveRegion.setAttribute("aria-live", "polite");
liveRegion.className = "visually-hidden";
liveRegion.dataset.role = "live-region";
document.body.appendChild(liveRegion);

// Exported so any caller (mutation success/failure paths, drag-and-drop) can announce a message to
// screen-reader users without reaching into the live region node directly.
export function announce(text: string): void {
  liveRegion.textContent = text;
}

// Memoized by state.board's own identity: filterPaletteItems (views/palette.ts) keys its own
// per-keystroke lowercased-index cache off THIS array's reference, so returning a fresh flatMap on
// every call (as this used to) defeated that cache on every render while the palette was open --
// re-lowercasing every task's id+title on every keystroke. state.board only ever gets a new
// reference when the board actually reloads/merges, so the flatMap only reruns then too.
let boardTasksCacheBoard: BoardData | null = null;
let boardTasksCache: TaskSummary[] = [];
// Exported so its memoization (see comment above) is directly testable.
export function allBoardTasks(): TaskSummary[] {
  if (state.board !== boardTasksCacheBoard) {
    boardTasksCacheBoard = state.board;
    boardTasksCache = state.board ? state.board.columns.flatMap((c) => c.tasks) : [];
  }
  return boardTasksCache;
}

// The board data the flat board actually renders/navigates: state.board with stale-done tasks
// stripped when the Hide-old-done toggle is on, otherwise state.board untouched. Deriving flat
// render, column counts, keyboard nav, and single-card patching all from this ONE definition keeps
// visualColumns indices in lockstep with what's on screen. `nowMs` is injected so callers within a
// single render share one clock reading.
function boardView(nowMs: number = Date.now()): BoardData | null {
  if (!state.board || !state.hideOldDone) return state.board;
  return {
    ...state.board,
    columns: state.board.columns.map((c) => ({ ...c, tasks: filterHiddenDone(c.tasks, true, nowMs) })),
  };
}

// Per-status count of tasks the Hide-old-done toggle is currently suppressing (only ever the done
// column) so renderBoard can show a subtle "(N hidden)" note instead of tasks silently vanishing.
function hiddenDoneCounts(nowMs: number = Date.now()): Record<string, number> {
  if (!state.board || !state.hideOldDone) return {};
  const counts: Record<string, number> = {};
  for (const c of state.board.columns) {
    const n = c.tasks.length - filterHiddenDone(c.tasks, true, nowMs).length;
    if (n > 0) counts[c.status] = n;
  }
  return counts;
}

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: "priority", label: "Priority" },
  { value: "updated", label: "Recently updated" },
  { value: "created", label: "Newest" },
  { value: "risk", label: "Risk" },
];
function sortFilterHtml(selected: SortKey): string {
  const options = SORT_OPTIONS.map(
    (o) => `<option value="${o.value}"${o.value === selected ? " selected" : ""}>${o.label}</option>`
  ).join("");
  return `<select class="select" data-role="sort-filter" aria-label="Sort tasks" title="Sort tasks">${options}</select>`;
}

const GROUP_OPTIONS: { value: GroupBy; label: string }[] = [
  { value: "none", label: "No grouping" },
  { value: "epic", label: "Group by epic" },
];
function groupFilterHtml(selected: GroupBy): string {
  const options = GROUP_OPTIONS.map(
    (o) => `<option value="${o.value}"${o.value === selected ? " selected" : ""}>${o.label}</option>`
  ).join("");
  return `<select class="select" data-role="group-filter" aria-label="Group tasks" title="Group tasks">${options}</select>`;
}

// The groups of the list in a queue view. null until the first board load is in.
function queueGroups(nowMs: number = Date.now()): QueueGroup[] | null {
  if (!state.board) return null;
  return state.view === "backlog" ? backlogGroups(allBoardTasks()) : inboxGroups(allBoardTasks(), nowMs);
}

function activityList(): ActivityItem[] | null {
  return state.events ? activityItems(state.events, allBoardTasks(), state.projectFilter) : null;
}

// The open task as a sheet. Shared by render() and patchSheetDom() so that the two never drift.
// " · oldest waits 13 days" for the inbox header, from one day on.
function oldestWait(groups: QueueGroup[], nowMs: number): string {
  const waiting = groups.filter((g) => !g.cleared).flatMap((g) => g.tasks.map((t) => t.updated_at)).sort();
  const oldest = waiting.length ? age(waiting[0], nowMs) : null;
  return oldest && oldest.days >= 1 ? ` · oldest waits ${oldest.long}` : "";
}

function sheetHtml(nowMs: number = Date.now()): string {
  if (!state.openTask) return "";
  const overlay = !isQueueView(state.view);
  let nav: { prev: string | null; next: string | null } | null = null;
  if (!overlay) {
    const ids = queueIds(queueGroups(nowMs) ?? [], state.expandedColumns);
    const at = ids.indexOf(state.openTask.data.id);
    nav = { prev: at > 0 ? ids[at - 1] : null, next: at === -1 ? null : (ids[at + 1] ?? null) };
  }
  return renderDetail({
    task: state.openTask,
    git: state.openTaskGit,
    movePopoverOpen: state.movePopoverOpen,
    banner: state.banner,
    busy: state.busy,
    commentDraft: state.commentDraft,
    criterionDraft: state.criterionDraft,
    testPlanDraft: state.testPlanDraft,
    regressionDraft: state.regressionDraft,
    subtaskDraft: state.subtaskDraft,
    optimisticCheck: state.optimisticCheck,
    overlay,
    moreOpen: state.moreOpen,
    noteHint: state.noteHint,
    nav,
    nowMs,
  });
}

// Wires the sheet's per-element input/keydown listeners (note box, checklist add fields,
// regression/subtask form controls, evidence file input). Extracted so patchSheetDom() can rewire
// a freshly-swapped-in sheet exactly like a full render() does, without duplicating the list.
function wireSheetInputs(): void {
  if (!state.openTask) return;
  const commentInput = root.querySelector<HTMLTextAreaElement>('[data-role="comment-input"]');
  commentInput?.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submitComment();
    }
  });
  commentInput?.addEventListener("input", () => {
    state.commentDraft = commentInput.value;
    if (state.noteHint && commentInput.value.trim()) { state.noteHint = false; patchSheetDom(); }
  });
  const criterionInput = root.querySelector<HTMLInputElement>('[data-role="add-criterion-input"]');
  criterionInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitChecklistAdd("acceptance");
    }
  });
  criterionInput?.addEventListener("input", () => { state.criterionDraft = criterionInput.value; });
  const testPlanInput = root.querySelector<HTMLInputElement>('[data-role="add-testplan-input"]');
  testPlanInput?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      submitChecklistAdd("test-plan");
    }
  });
  testPlanInput?.addEventListener("input", () => { state.testPlanDraft = testPlanInput.value; });
  const regressionModeSelect = root.querySelector<HTMLSelectElement>('[data-role="regression-mode-select"]');
  regressionModeSelect?.addEventListener("change", () => {
    state.regressionDraft.mode = regressionModeSelect.value;
    render();
  });
  const regressionTitleInput = root.querySelector<HTMLInputElement>('[data-role="regression-title-input"]');
  regressionTitleInput?.addEventListener("input", () => { state.regressionDraft.title = regressionTitleInput.value; });
  const regressionCommandInput = root.querySelector<HTMLInputElement>('[data-role="regression-command-input"]');
  regressionCommandInput?.addEventListener("input", () => { state.regressionDraft.command = regressionCommandInput.value; });
  const regressionExpectedInput = root.querySelector<HTMLInputElement>('[data-role="regression-expected-input"]');
  regressionExpectedInput?.addEventListener("input", () => { state.regressionDraft.expected = regressionExpectedInput.value; });
  const subtaskModeSelect = root.querySelector<HTMLSelectElement>('[data-role="subtask-mode-select"]');
  subtaskModeSelect?.addEventListener("change", () => {
    state.subtaskDraft.mode = subtaskModeSelect.value as SubtaskDraft["mode"];
    render();
  });
  const subtaskTitleInput = root.querySelector<HTMLInputElement>('[data-role="subtask-title-input"]');
  subtaskTitleInput?.addEventListener("input", () => { state.subtaskDraft.title = subtaskTitleInput.value; });
  const subtaskExistingInput = root.querySelector<HTMLInputElement>('[data-role="subtask-existing-input"]');
  subtaskExistingInput?.addEventListener("input", () => { state.subtaskDraft.existingId = subtaskExistingInput.value; });
  const evidenceFileInput = root.querySelector<HTMLInputElement>('[data-role="evidence-file-input"]');
  evidenceFileInput?.addEventListener("change", () => {
    const file = evidenceFileInput.files?.[0];
    if (!file) return;
    const captionInput = root.querySelector<HTMLInputElement>('[data-role="evidence-caption-input"]');
    submitEvidence(file, captionInput?.value.trim() ?? "");
    evidenceFileInput.value = ""; // allow re-selecting the same file later
  });
}

// Minimal focus trap for a dialog (drawer or new-task modal): focus into it if focus isn't already
// inside (avoids re-stealing focus from, e.g., a comment textarea on every re-render), and keep
// Tab/Shift+Tab cycling within the dialog rather than escaping to the page behind it. Shared by the
// full render() and by patchSheetDom() so a targeted sheet patch preserves the exact same
// behavior as a full rebuild.
function applyDialogFocusTrap(dialog: HTMLElement): void {
  // The palette and the help sit above the dialog and own the focus.
  if (state.paletteOpen || state.helpOpen) return;
  if (!dialog.contains(document.activeElement)) {
    const focusable = dialog.querySelector<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    (focusable ?? dialog).focus();
  }
  dialog.addEventListener("keydown", (ev) => {
    if (ev.key !== "Tab") return;
    const focusables = Array.from(
      dialog.querySelectorAll<HTMLElement>('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
    ).filter((el) => !el.hasAttribute("disabled"));
    if (focusables.length === 0) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    if (ev.shiftKey && document.activeElement === first) {
      ev.preventDefault();
      last.focus();
    } else if (!ev.shiftKey && document.activeElement === last) {
      ev.preventDefault();
      first.focus();
    }
  });
}

// What render() must carry across its innerHTML rebuild: the scroll position of each scroll area
// (`data-scroll`) and the focused control with its caret.
type UiSnapshot = { scroll: Map<string, number>; focus: { selector: string; start: number | null; end: number | null } | null };

const FOCUS_KEYS = ["id", "type", "view", "status", "section", "index", "mode", "filter", "lane", "project"] as const;

function focusSelector(el: HTMLElement | null): string | null {
  const data = el?.dataset;
  if (!el || !data || typeof root.contains !== "function" || !root.contains(el)) return null;
  if (data.role) return `[data-role="${CSS.escape(data.role)}"]`;
  if (!data.action) return null;
  let selector = `[data-action="${CSS.escape(data.action)}"]`;
  for (const key of FOCUS_KEYS) {
    if (data[key] !== undefined) selector += `[data-${key}="${CSS.escape(data[key]!)}"]`;
  }
  return selector;
}

function captureUiState(): UiSnapshot {
  const scroll = new Map<string, number>();
  root.querySelectorAll<HTMLElement>("[data-scroll]").forEach((el) => scroll.set(el.dataset.scroll!, el.scrollTop));
  const active = document.activeElement as HTMLInputElement | null;
  const selector = focusSelector(active);
  if (!selector || !active) return { scroll, focus: null };
  let start: number | null = null;
  let end: number | null = null;
  try {
    start = active.selectionStart ?? null;
    end = active.selectionEnd ?? null;
  } catch {
    // a control without a text selection
  }
  return { scroll, focus: { selector, start, end } };
}

function restoreUiState(ui: UiSnapshot): void {
  root.querySelectorAll<HTMLElement>("[data-scroll]").forEach((el) => {
    const top = ui.scroll.get(el.dataset.scroll!);
    if (top) el.scrollTop = top;
  });
  if (!ui.focus) return;
  const el = root.querySelector<HTMLInputElement>(ui.focus.selector);
  if (!el) return;
  // A dialog that opened in this render owns the focus: do not hand it back to a control behind.
  const layer = root.querySelector(".palette-overlay, .modal-overlay, .help-overlay") ?? root.querySelector(".drawer");
  if (layer && !layer.contains(el)) return;
  if (el !== document.activeElement) el.focus({ preventScroll: true });
  // Also for a field that got its focus back another way: a rebuilt input starts with the caret
  // at 0, and the next typed character would land before the text.
  if (ui.focus.start === null) return;
  try {
    el.setSelectionRange(ui.focus.start, ui.focus.end ?? ui.focus.start);
  } catch {
    // a control without a text selection
  }
}

function sidebarCounts(): { inbox: number; backlog: number; papercuts: number; inProgress: number; queued: number; fixing: number } | null {
  const board = state.board;
  if (!board) return null;
  const n = (status: string) => board.columns.find((c) => c.status === status)?.tasks.length ?? 0;
  return {
    inbox: n("ready_for_manual_test") + n("ready_for_final_review") + n("blocked"),
    backlog: n("backlog"),
    papercuts: board.openPapercutCount ?? 0,
    inProgress: n("in_progress"),
    queued: n("ready_for_ai"),
    fixing: n("manual_test_failed"),
  };
}

const VIEW_TITLES: Record<ViewName, string> = {
  inbox: "Inbox", activity: "Activity", backlog: "Backlog", board: "Board",
  search: "Search", stats: "Stats", projects: "Projects", papercuts: "Papercuts",
};

// Exported solely so its scroll-preservation behavior (see the save/restore block below) is
// directly testable against a fake DOM, without going through a full loadBoard()/network round trip.
export function render(): void {
  // Preserve scroll across the full innerHTML rebuild below: the board's horizontal scroll plus
  // each column's own vertical scroll, restored by matching data-status once the new DOM is in.
  // This used to run only inside pollBoard's re-render, so every OTHER render() call (sort change,
  // hide-old-done toggle, opening/closing the help overlay, a single-task mutation's fallback
  // render, etc.) reset every column's scroll to the top -- hoisted here so all of them keep it.
  const boardScrollLeft = root.querySelector<HTMLElement>(".board")?.scrollLeft ?? 0;
  const epicScrollLeft = root.querySelector<HTMLElement>(".epic-board")?.scrollLeft ?? 0;
  const colScroll = new Map<string, number>();
  root.querySelectorAll<HTMLElement>(".column-cards[data-status]").forEach((el) => {
    colScroll.set(el.dataset.status!, el.scrollTop);
  });

  const ui = captureUiState();
  const nowMs = Date.now();
  const queue = isQueueView(state.view);
  const counts = sidebarCounts();
  const groups = queue ? queueGroups(nowMs) : null;
  const activity = activityList();

  let viewBody = "";
  if (state.view === "board") {
    const controls = `<div class="view-head">
        <h1>Board</h1>
        <span class="spacer"></span>
        ${sortFilterHtml(state.sortKey)}
        ${groupFilterHtml(state.groupBy)}
        <button class="btn" data-action="toggle-hide-done" aria-pressed="${state.hideOldDone}" title="Hide done tasks older than 14 days">Hide old done</button>
      </div>`;
    viewBody =
      controls +
      (state.groupBy === "epic"
        ? renderEpicBoard(groupIntoLanes(filterHiddenDone(allBoardTasks(), state.hideOldDone, nowMs), state.sortKey), state.board?.statuses ?? [], state.collapsedLanes)
        : renderBoard(boardView(nowMs), state.boardSelected, state.collapsedColumns, state.sortKey, hiddenDoneCounts(nowMs), state.expandedColumns));
  } else if (state.view === "activity") {
    viewBody = renderActivity({ items: activity, filter: state.activityFilter, seen: state.seen, now: new Date(nowMs) });
  } else if (state.view === "search") {
    viewBody = renderSearch(state.searchTerm, state.searchResults);
  } else if (state.view === "projects") {
    viewBody = renderProjects(state.stats);
  } else if (state.view === "papercuts") {
    viewBody = renderPapercuts(state.papercuts, state.papercutFilters, new Date(nowMs), state.papercutExpanded);
  } else if (state.view === "stats") {
    viewBody = renderStats(state.stats);
  }

  const list = !queue
    ? ""
    : state.view === "inbox"
      ? renderQueue({
          title: "Inbox",
          summary: counts ? (counts.inbox === 0 ? "Nothing waits for you" : `${counts.inbox} need you${oldestWait(groups ?? [], nowMs)}`) : "",
          groups,
          selectedId: state.openTaskId,
          expanded: state.expandedColumns,
          showProject: !state.projectFilter,
          hint: `<kbd>J</kbd> <kbd>K</kbd> move`,
          emptyText: "A task shows here when an agent hands it over.",
          failed: state.banner?.kind === "error",
          stampedId: state.stampedId,
          nowMs,
        })
      : renderQueue({
          title: "Backlog",
          summary: counts ? (counts.backlog === 0 ? "The backlog is empty" : `${counts.backlog} ${counts.backlog === 1 ? "task" : "tasks"}`) : "",
          groups,
          selectedId: state.openTaskId,
          expanded: state.expandedColumns,
          showProject: false,
          hint: `<kbd>A</kbd> send to AI <kbd>E</kbd> archive`,
          emptyText: "Press C to add a task.",
          failed: state.banner?.kind === "error",
          stampedId: null,
          nowMs,
        });
  // The stamp plays one time: the next render shows the row without it.
  state.stampedId = null;

  const sheet = sheetHtml(nowMs);
  const viewBanner = state.openTask || !state.banner ? "" : `<div class="view-banner">${bannerHtml(state.banner)}</div>`;
  const main = queue
    ? `<main class="sheet-host">${viewBanner}${sheet || (groups && groups.length > 0 ? `<p class="sheet-empty">Select a task to see it here.</p>` : "")}</main>`
    : `<main class="view-body" data-scroll="view:${state.view}" aria-label="${VIEW_TITLES[state.view]}">${viewBanner}${viewBody}</main>`;

  const palette = state.paletteOpen
    ? renderPalette(state.paletteQuery, filterPaletteItems(state.paletteQuery, allBoardTasks()), state.paletteActiveIndex)
    : "";

  const help = state.helpOpen ? renderHelp() : "";

  const newTaskModal = state.newTaskOpen
    ? renderNewTask(state.newTaskForm, state.newTaskBanner, state.newTaskBusy, state.board?.projects ?? [], state.newTaskDup)
    : "";

  root.innerHTML = `
    <div class="app${queue ? "" : " wide"}">
      ${renderSidebar({
        view: state.view,
        projects: state.board?.projects ?? [],
        projectFilter: state.projectFilter,
        counts,
        newEvents: state.view === "activity" || !state.seen || !activity ? 0 : activity.filter((i) => i.eventId > state.seen!.id).length,
        papercutWarn: shouldNudgeOnPapercuts(counts?.papercuts ?? 0),
        auditOn: state.board?.auditEnabled ?? false,
      })}
      ${list}
      ${main}
    </div>
    ${!queue && sheet ? `<div class="scrim" data-action="close-drawer"></div>${sheet}` : ""}
    ${palette}
    ${help}
    ${newTaskModal}
  `;

  wireSheetInputs();
  if (state.newTaskOpen) {
    const typeSelect = root.querySelector<HTMLSelectElement>('[data-role="new-task-type"]');
    typeSelect?.addEventListener("change", () => { state.newTaskForm.type = typeSelect.value as NewTaskForm["type"]; });
    const projectSelect = root.querySelector<HTMLSelectElement>('[data-role="new-task-project"]');
    projectSelect?.addEventListener("change", () => {
      // Selecting "New project…" flips into new-project mode; re-render so the text input appears
      // (or disappears when switching back to an existing project). Every other draft field is kept
      // in state by its own input handler, so a re-render never loses in-progress typing.
      state.newTaskForm.project = projectSelect.value;
      render();
    });
    const newProjectInput = root.querySelector<HTMLInputElement>('[data-role="new-task-project-new"]');
    newProjectInput?.addEventListener("input", () => { state.newTaskForm.newProjectName = newProjectInput.value; });
    const titleInput = root.querySelector<HTMLInputElement>('[data-role="new-task-title"]');
    titleInput?.addEventListener("input", () => { state.newTaskForm.title = titleInput.value; });
    const descriptionInput = root.querySelector<HTMLTextAreaElement>('[data-role="new-task-description"]');
    descriptionInput?.addEventListener("input", () => { state.newTaskForm.description = descriptionInput.value; });
    const riskSelect = root.querySelector<HTMLSelectElement>('[data-role="new-task-risk"]');
    riskSelect?.addEventListener("change", () => { state.newTaskForm.risk = riskSelect.value; });
    const regressionCheckbox = root.querySelector<HTMLInputElement>('[data-role="new-task-regression"]');
    regressionCheckbox?.addEventListener("change", () => { state.newTaskForm.regressionRequired = regressionCheckbox.checked; });
  }
  wirePaletteInput(root, paletteHost);
  const overlayOpen = (!queue && !!state.openTask) || state.newTaskOpen || state.paletteOpen || state.helpOpen;
  if (state.view === "search") {
    const input = root.querySelector<HTMLInputElement>('[data-role="search-input"]');
    if (!ui.focus && !overlayOpen) input?.focus();
    input?.addEventListener("input", () => {
      state.searchTerm = input.value;
      runSearch();
    });
  }
  if (state.view === "papercuts") wirePapercutFilters();
  const projectSelect = root.querySelector<HTMLSelectElement>('[data-role="project-filter"]');
  projectSelect?.addEventListener("change", () => setProjectFilter(projectSelect.value));
  const sortSelect = root.querySelector<HTMLSelectElement>('[data-role="sort-filter"]');
  sortSelect?.addEventListener("change", () => setSort(sortSelect.value as SortKey));
  const groupSelect = root.querySelector<HTMLSelectElement>('[data-role="group-filter"]');
  groupSelect?.addEventListener("change", () => setGroupBy(groupSelect.value as GroupBy));

  restoreUiState(ui);
  if ((!queue && state.openTask) || state.newTaskOpen) {
    const dialog = root.querySelector<HTMLElement>(state.newTaskOpen ? ".modal" : ".drawer");
    if (dialog) applyDialogFocusTrap(dialog);
  }

  const boardEl = root.querySelector<HTMLElement>(".board");
  if (boardEl) boardEl.scrollLeft = boardScrollLeft;
  const epicEl = root.querySelector<HTMLElement>(".epic-board");
  if (epicEl) epicEl.scrollLeft = epicScrollLeft;
  root.querySelectorAll<HTMLElement>(".column-cards[data-status]").forEach((el) => {
    const prev = colScroll.get(el.dataset.status!);
    if (prev !== undefined) el.scrollTop = prev;
  });
}

// ------------------------------------------------------------------ data --

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Pure decision for whether a banner change is worth announcing to a screen reader: only a real
// TRANSITION to a new, different, non-null banner -- never a banner clearing (nothing to read out)
// and never an unchanged re-render setting the exact same {kind, text} it already had (which would
// otherwise re-announce identical text on every render() while that banner is still showing).
export function bannerAnnouncement(prev: Banner, next: Banner): string | null {
  if (!next) return null;
  if (prev && prev.kind === next.kind && prev.text === next.text) return null;
  return next.text;
}

// The one place state.banner is ever assigned (every "state.banner = " call site below goes
// through this instead) -- so every transition reaches the aria-live region via bannerAnnouncement
// without each call site having to remember to announce it itself.
function setBanner(next: Banner): void {
  const text = bannerAnnouncement(state.banner, next);
  state.banner = next;
  if (text) announce(text);
}

async function withErrorBanner(fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
  } catch (err) {
    setBanner({ kind: "error", text: errorText(err) });
    render();
  }
}

// Counts the changes to the board that this tab made or asked for. A poll that started before one
// of them carries an older board and is dropped.
let boardEpoch = 0;

async function loadBoard(): Promise<void> {
  boardEpoch++;
  await withErrorBanner(async () => {
    state.board = await api.getBoard(state.projectFilter || undefined);
    render();
  });
}

const SEEN_KEY = "aiqa.ui.seenEvent";
// Activity with a project filter shows the events of that project only, so each project has its
// own marker. A visit without a filter shows all events and counts for each project.
const seenKey = (): string => (state.projectFilter ? `${SEEN_KEY}:${state.projectFilter}` : SEEN_KEY);

function readSeen(): SeenMarker | null {
  try {
    const all = parseSeenMarker(localStorage.getItem(SEEN_KEY));
    const own = state.projectFilter ? parseSeenMarker(localStorage.getItem(seenKey())) : null;
    return own && (!all || own.id > all.id) ? own : all;
  } catch {
    return null;
  }
}

// Best-effort, like saveUiPrefs: storage can be off.
function storeSeen(marker: SeenMarker, key: string = seenKey()): void {
  try {
    localStorage.setItem(key, JSON.stringify(marker));
  } catch {
    // ignore
  }
}

// Loads the newest ledger events for Activity and for the "N new" count in the sidebar.
let eventsRequest = 0;
async function loadEvents(): Promise<void> {
  const request = ++eventsRequest;
  try {
    const events = await api.getEvents();
    // A newer request is on its way: this answer is the older one.
    if (request !== eventsRequest) return;
    state.events = events;
    if (events.length > 0) {
      const marker = { id: events[0].id, at: new Date().toISOString() };
      // On the first run nothing counts as new. During a visit to Activity the stored marker moves
      // on, and state.seen keeps the old one so that the divider stays where the visit began.
      if (!state.seen) {
        state.seen = marker;
        storeSeen(marker, SEEN_KEY);
      } else if (state.view === "activity") {
        storeSeen(marker);
      }
    }
  } catch (err) {
    if (request !== eventsRequest) return;
    // The feed is an extra. Only Activity itself reports that it could not load.
    if (!state.events) state.events = [];
    if (state.view === "activity") setBanner({ kind: "error", text: errorText(err) });
  }
  render();
}

// In a queue view the first task opens by itself, so the sheet is never empty while work waits.
// Not called on every render: Esc must be able to close the sheet.
function ensureQueueSelection(): void {
  if (!isQueueView(state.view) || !state.board || state.openTaskId) return;
  const first = queueIds(queueGroups() ?? [], state.expandedColumns)[0];
  if (first) openTask(first);
}

let searchDebounce: ReturnType<typeof setTimeout> | undefined;
function runSearch(): void {
  clearTimeout(searchDebounce);
  const term = state.searchTerm.trim();
  if (!term) {
    state.searchResults = [];
    render();
    return;
  }
  searchDebounce = setTimeout(async () => {
    try {
      const res = await api.search(term, state.projectFilter || undefined);
      state.searchResults = res.results;
    } catch {
      state.searchResults = [];
    }
    render();
  }, 150);
}

async function loadPapercuts(): Promise<void> {
  await withErrorBanner(async () => {
    const status = state.papercutFilters.status;
    const res = await api.getPapercuts(status);
    if (status !== state.papercutFilters.status) return; // a newer status was selected meanwhile
    state.papercuts = res.papercuts;
    render();
  });
}

function wirePapercutFilters(): void {
  const f = state.papercutFilters;
  const status = root.querySelector<HTMLSelectElement>('[data-role="pc-status"]');
  status?.addEventListener("change", () => { f.status = status.value; state.papercuts = null; render(); loadPapercuts(); });
  const project = root.querySelector<HTMLSelectElement>('[data-role="pc-project"]');
  project?.addEventListener("change", () => { f.project = project.value; render(); });
  const category = root.querySelector<HTMLSelectElement>('[data-role="pc-category"]');
  category?.addEventListener("change", () => { f.category = category.value; render(); });
  const age = root.querySelector<HTMLSelectElement>('[data-role="pc-age"]');
  age?.addEventListener("change", () => { f.minAgeDays = Number(age.value); render(); });
  const search = root.querySelector<HTMLInputElement>('[data-role="pc-search"]');
  search?.addEventListener("input", () => {
    f.search = search.value;
    render();
  });
}

// Resolve / Ignore / Promote from the Papercuts view: one mutation, then reload the list and the
// board payload (the sidebar count) so both reflect the change.
async function papercutAction(action: string, id: string, type?: string): Promise<void> {
  if (state.busy) return;
  let reason: string | undefined;
  if (action === "ignore") {
    const answer = window.prompt(`Ignore ${id}? Optional reason:`, "");
    if (answer === null) return;
    reason = answer.trim() || undefined;
  }
  state.busy = true;
  boardEpoch++;
  setBanner(null);
  try {
    if (action === "promote") {
      const res = await api.postPapercutPromote(id, type === "feature" ? "feature" : "bug");
      setBanner({ kind: "notice", text: `${id} promoted to ${res.id}` });
    } else {
      await api.postPapercutAction(id, action === "ignore" ? "ignore" : "resolve", reason);
    }
    state.papercuts = (await api.getPapercuts(state.papercutFilters.status)).papercuts;
    state.board = await api.getBoard(state.projectFilter || undefined);
  } catch (err) {
    setBanner({ kind: "error", text: errorText(err) });
  } finally {
    state.busy = false;
    render();
  }
}

async function loadStats(): Promise<void> {
  await withErrorBanner(async () => {
    state.stats = await api.getStats(state.projectFilter || undefined);
    render();
  });
}

function setProjectFilter(project: string): void {
  if (state.projectFilter === project) return;
  state.projectFilter = project;
  saveUiPrefs();
  state.seen = readSeen();
  if (state.events) loadEvents();
  loadBoard().then(() => {
    // The open task of a queue view must belong to the list beside it.
    if (isQueueView(state.view) && state.openTask && project && state.openTask.data.project !== project) {
      clearOpenTask();
      render();
      ensureQueueSelection();
    }
  });
  if (state.view === "search") runSearch();
  if (state.view === "stats" || state.view === "projects") loadStats();
}

function setSort(key: SortKey): void {
  if (state.sortKey === key) return;
  state.sortKey = key;
  saveUiPrefs();
  render();
}

function setGroupBy(group: GroupBy): void {
  if (state.groupBy === group) return;
  state.groupBy = group;
  saveUiPrefs();
  render();
}

// ---------------------------------------------------------- ui prefs (localStorage) --

const UI_PREFS_KEY = "aiqa.ui";
const SORT_KEYS: readonly SortKey[] = ["priority", "updated", "created", "risk"];
const GROUP_BYS: readonly GroupBy[] = ["none", "epic"];

type UiPrefs = { collapsedColumns: Set<string>; projectFilter: string; sortKey: SortKey; groupBy: GroupBy; collapsedLanes: Set<string>; hideOldDone: boolean };

// Pure parse/merge of the persisted UI-prefs blob so it's unit-testable without a real localStorage.
// Defensive by construction: null/malformed JSON, a non-object, missing or wrong-typed fields, and
// an unrecognized sortKey all fall back to the corresponding `defaults` value. The caller passes the
// live state defaults, so the "archived collapsed" default survives whenever nothing was stored.
export function parseUiPrefs(raw: string | null, defaults: UiPrefs): UiPrefs {
  if (!raw) return defaults;
  let obj: unknown;
  try {
    obj = JSON.parse(raw);
  } catch {
    return defaults;
  }
  if (!obj || typeof obj !== "object") return defaults;
  const o = obj as Record<string, unknown>;
  const collapsedColumns = Array.isArray(o.collapsedColumns)
    ? new Set<string>(o.collapsedColumns.filter((s): s is string => typeof s === "string"))
    : defaults.collapsedColumns;
  const projectFilter = typeof o.projectFilter === "string" ? o.projectFilter : defaults.projectFilter;
  const sortKey = SORT_KEYS.includes(o.sortKey as SortKey) ? (o.sortKey as SortKey) : defaults.sortKey;
  const groupBy = GROUP_BYS.includes(o.groupBy as GroupBy) ? (o.groupBy as GroupBy) : defaults.groupBy;
  const collapsedLanes = Array.isArray(o.collapsedLanes)
    ? new Set<string>(o.collapsedLanes.filter((s): s is string => typeof s === "string"))
    : defaults.collapsedLanes;
  const hideOldDone = typeof o.hideOldDone === "boolean" ? o.hideOldDone : defaults.hideOldDone;
  return { collapsedColumns, projectFilter, sortKey, groupBy, collapsedLanes, hideOldDone };
}

// Best-effort persist — localStorage can throw in private mode / when storage is disabled, so a
// failure here must never break the interaction that triggered it.
function saveUiPrefs(): void {
  try {
    localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({
        collapsedColumns: Array.from(state.collapsedColumns),
        projectFilter: state.projectFilter,
        sortKey: state.sortKey,
        groupBy: state.groupBy,
        collapsedLanes: Array.from(state.collapsedLanes),
        hideOldDone: state.hideOldDone,
      })
    );
  } catch {
    // ignore — persistence is best-effort
  }
}

// Read + apply persisted prefs into state. Wrapped so a throwing/absent localStorage degrades to the
// existing defaults (including archived-collapsed) rather than crashing boot.
function loadUiPrefs(): void {
  let raw: string | null;
  try {
    raw = localStorage.getItem(UI_PREFS_KEY);
  } catch {
    raw = null;
  }
  const prefs = parseUiPrefs(raw, {
    collapsedColumns: state.collapsedColumns,
    projectFilter: state.projectFilter,
    sortKey: state.sortKey,
    groupBy: state.groupBy,
    collapsedLanes: state.collapsedLanes,
    hideOldDone: state.hideOldDone,
  });
  state.collapsedColumns = prefs.collapsedColumns;
  state.projectFilter = prefs.projectFilter;
  state.sortKey = prefs.sortKey;
  state.groupBy = prefs.groupBy;
  state.collapsedLanes = prefs.collapsedLanes;
  state.hideOldDone = prefs.hideOldDone;
}

// The id of the task that the sheet shows. Null while another task loads: the old sheet is still
// on screen then, and an action in it must not reach the task that loads.
function sheetTaskId(): string | null {
  return state.openTask && state.openTask.data.id === state.openTaskId ? state.openTaskId : null;
}

export function isStaleTaskResponse(currentOpenTaskId: string | null, requestedId: string): boolean {
  return currentOpenTaskId !== requestedId;
}

function clearOpenTask(): void {
  state.openTaskId = null;
  state.openTask = null;
  state.openTaskGit = null;
  gitRequestedFor = null;
  state.movePopoverOpen = false;
  state.noteHint = false;
  state.commentDraft = "";
  state.criterionDraft = "";
  state.testPlanDraft = "";
  state.regressionDraft = { mode: "manual", title: "", command: "", expected: "" };
  state.subtaskDraft = { mode: "new", title: "", existingId: "" };
}

async function openTask(id: string, opts: { syncHash?: boolean } = {}): Promise<void> {
  const requestedId = id;
  const overlay = !isQueueView(state.view);
  if (overlay && !state.openTask) focusBeforeDialog = document.activeElement as HTMLElement | null;
  await withErrorBanner(async () => {
    clearOpenTask();
    state.openTaskId = id;
    setBanner(null);
    let task: TaskDetail;
    try {
      task = await api.getTask(id);
    } catch (err) {
      if (state.openTaskId === id) state.openTaskId = null;
      throw err;
    }
    // If a newer openTask() call has since changed the target (e.g. task A's slow response
    // resolving after task B was opened), discard this stale response silently.
    if (isStaleTaskResponse(state.openTaskId, requestedId)) return;
    state.openTask = task;
    if (task.data.role === "epic") state.moreOpen.add("subtasks");
    if (overlay) {
      if (opts.syncHash !== false && location.hash !== `#/task/${id}`) location.hash = `#/task/${id}`;
    } else if (TASK_HASH_RE.test(location.hash) && location.hash !== `#/task/${id}` && typeof history !== "undefined") {
      // A queue view shows the task beside the list: the address stays the address of the view.
      // The link to this task itself stays, so that a reload opens the task again.
      history.replaceState(null, "", VIEW_TO_HASH[state.view]);
    }
    render();
    root.querySelector<HTMLElement>('.row[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
    if (state.moreOpen.has("details")) loadTaskGit(id);
  });
}

// The task whose audit log was requested. Stops a second request for the same task, also after a
// request that failed.
let gitRequestedFor: string | null = null;

async function loadTaskGit(id: string): Promise<void> {
  if (gitRequestedFor === id) return;
  gitRequestedFor = id;
  try {
    const git = await api.getTaskGit(id);
    if (state.openTaskId !== id) return;
    state.openTaskGit = git;
    if (!patchSheetDom()) render();
  } catch {
    // The audit log is an extra: the sheet works without it.
  }
}

function closeDrawer(opts: { syncHash?: boolean } = {}): void {
  clearOpenTask();
  setBanner(null);
  if (opts.syncHash !== false && TASK_HASH_RE.test(location.hash)) location.hash = VIEW_TO_HASH[state.view];
  render();
  if (focusBeforeDialog && document.contains(focusBeforeDialog)) focusBeforeDialog.focus();
  focusBeforeDialog = null;
}

async function refreshOpenTask(): Promise<void> {
  if (!state.openTaskId) return;
  state.openTask = await api.getTask(state.openTaskId);
  if (state.moreOpen.has("details")) state.openTaskGit = await api.getTaskGit(state.openTaskId);
}

async function refreshSearchResults(): Promise<void> {
  if (state.searchResults === null) return;
  const term = state.searchTerm.trim();
  if (!term) { state.searchResults = []; return; }
  try {
    const res = await api.search(term, state.projectFilter || undefined);
    state.searchResults = res.results;
  } catch {
    // leave the existing (stale) results rather than let a transient refresh failure blow away
    // the mutation's own success/warning banner
  }
}

// -------------------------------------------------------------- mutations --

// The real GET /api/tasks/:id response (src/server/api.ts getTask) sends `title` as a SIBLING of
// `data`, not inside it -- `data` is the raw core TaskData, which has no `title` key at all and no
// `childProgress` key either (that's a board-only aggregate the single-task endpoint never
// computes). Merging `task.data` straight into the board therefore produced a summary with
// `title === undefined` (escapeHtml throws on it downstream) and `childProgress === undefined`
// (silently dropping the epic's progress badge). This folds the sibling `title` back in and, since
// the single-task refetch has no way to recompute childProgress, falls back to whatever the board
// already had for that task rather than wiping it out.
function taskDetailToSummary(task: TaskDetail, board: BoardData): TaskSummary {
  const previous = board.columns.flatMap((c) => c.tasks).find((t) => t.id === task.data.id);
  return { ...task.data, title: task.title, childProgress: task.data.childProgress ?? previous?.childProgress ?? null };
}

// Merges one refetched task into the in-memory board data, replacing a full `/api/board` refetch
// for mutations that only ever change a single task row (comment, checkbox, move, pass/fail, done,
// priority, single-evidence-add). Pure and side-effect-free so it's unit-testable without a DOM:
// drops the task from whichever column currently holds it, drops any now-empty column that isn't
// the task's new status (mirroring getBoard's own "only non-empty columns" contract), then
// re-inserts the task into its (possibly newly-created) column in priority order.
export function mergeTaskIntoBoard(board: BoardData, task: TaskSummary): BoardData {
  const columns = board.columns
    .map((c) => ({ status: c.status, tasks: c.tasks.filter((t) => t.id !== task.id) }))
    .filter((c) => c.tasks.length > 0 || c.status === task.status);
  let target = columns.find((c) => c.status === task.status);
  if (!target) {
    target = { status: task.status, tasks: [] };
    columns.push(target);
  }
  const insertAt = target.tasks.findIndex((t) => t.priority > task.priority);
  if (insertAt === -1) target.tasks.push(task);
  else target.tasks.splice(insertAt, 0, task);
  return { ...board, columns };
}

// Patches just the one board card in the live DOM, in place, without touching anything else on the
// page. Only handles the common case — the task is already showing in its (unchanged) column — so
// a cross-column move (status changed) returns false and lets the caller fall back to a full
// render(), which is the only path that also has to update column counts/empty-state placeholders.
function patchBoardCardDom(taskId: string): boolean {
  if (state.view !== "board" || !state.board) return false;
  const cols = visualColumns(boardView(), state.sortKey);
  for (let ci = 0; ci < cols.length; ci++) {
    const ri = cols[ci].tasks.findIndex((t) => t.id === taskId);
    if (ri === -1) continue;
    const task = cols[ci].tasks[ri];
    const columnEl = root.querySelector<HTMLElement>(`.column-cards[data-status="${cols[ci].status}"]`);
    const cardEl = columnEl?.querySelector<HTMLElement>(`.card[data-id="${task.id}"]`);
    if (!columnEl || !cardEl) return false;
    const selected = state.boardSelected?.col === ci && state.boardSelected?.row === ri;
    cardEl.outerHTML = cardHtml(task, { selected, draggable: true });
    return true;
  }
  return false;
}

// Replaces just the sheet of the open task in place: re-renders it from current state, rewires its
// inputs, and keeps scroll and focus, without touching the rest of the page. Returns false (the
// caller falls back to render()) when no sheet is in the DOM.
function patchSheetDom(): boolean {
  if (!state.openTask) return false;
  const existing = root.querySelector<HTMLElement>('[data-role="sheet"]');
  if (!existing) return false;
  const ui = captureUiState();
  existing.outerHTML = sheetHtml();
  wireSheetInputs();
  restoreUiState(ui);
  const dialog = root.querySelector<HTMLElement>(".drawer");
  if (dialog) applyDialogFocusTrap(dialog);
  return true;
}

// Refetches a single task and folds it into client state (board + open drawer, as applicable) —
// the replacement for the old "reload everything" pattern. Falls back to a full board reload if the
// single-task refetch itself fails, so a transient error never leaves state stale.
//
// When the refetched task has a parent, its parent's own board card renders a childProgress
// ("N of M done") count derived from every child's status — so marking this task done or moving it
// into/out of "done" can change what the parent's card should show. Refetch and merge the parent's
// summary too in that case, and return its id so refreshDomAfterMutation() knows to patch its card
// (or fall back to a full render if that card isn't reachable).
export async function applyMutationEffects(affectedTaskId: string | null): Promise<string | null> {
  if (!affectedTaskId) {
    // Some mutations (linking/creating a subtask) touch more than one task's summary (e.g. the
    // parent's child-progress count) — those pass null and get the previous full-refetch behavior.
    await Promise.all([loadBoard(), refreshOpenTask(), refreshSearchResults()]);
    return null;
  }
  let parentId: string | null = null;
  try {
    const task = await api.getTask(affectedTaskId);
    if (state.board) state.board = mergeTaskIntoBoard(state.board, taskDetailToSummary(task, state.board));
    if (state.openTaskId === affectedTaskId) {
      state.openTask = task;
      if (state.moreOpen.has("details")) state.openTaskGit = await api.getTaskGit(affectedTaskId);
    }
    parentId = task.data.parent_id;
    if (parentId) {
      const parentTask = await api.getTask(parentId);
      if (state.board) state.board = mergeTaskIntoBoard(state.board, taskDetailToSummary(parentTask, state.board));
      if (state.openTaskId === parentId) state.openTask = parentTask;
    }
  } catch {
    await loadBoard();
  }
  await refreshSearchResults();
  return parentId;
}

// Decides how to reflect the post-mutation state on screen: a targeted patch (drawer and/or a
// single board card) when nothing else on the page needs to change, otherwise the existing full
// render(). A banner (error/warning) lives outside both patch targets, so it always forces a full
// render to make sure it's shown. `parentId` (from applyMutationEffects) is the mutated task's
// parent, if any — its board card needs patching too since its childProgress count may have
// changed; if that patch can't be applied while the board is actually visible, fall back to a full
// render rather than leave the parent card showing a stale count.
function refreshDomAfterMutation(affectedTaskId: string | null, parentId: string | null = null): void {
  // A queue view shows the task in the list too (age, group), so it renders as a whole.
  if (state.banner || isQueueView(state.view)) { render(); return; }
  // patchBoardCardDom only understands the flat single-status columns; in epic swimlane mode a
  // mutation can move a card between lane cells and shift lane progress, so single-card patching
  // can't stay correct. Fall back to a full render() — the simplest correct behavior. (The drawer,
  // which is layout-independent, still gets its targeted patch below when it's the open task.)
  const canPatchBoard = state.view === "board" && state.groupBy === "none";
  if (state.openTask && affectedTaskId && affectedTaskId === state.openTaskId) {
    if (patchSheetDom()) {
      // The board sits behind the open drawer (not visible), but keep its state-backed DOM correct
      // for whenever the drawer closes — a missed patch here just falls through silently, it does
      // not force a full render since the board isn't even on screen right now.
      if (canPatchBoard) {
        patchBoardCardDom(affectedTaskId);
        if (parentId) patchBoardCardDom(parentId);
      }
      return;
    }
  } else if (canPatchBoard && affectedTaskId && patchBoardCardDom(affectedTaskId)) {
    if (!parentId || patchBoardCardDom(parentId)) return;
  }
  render();
}

export async function runMutation(
  affectedTaskId: string | null,
  fn: () => Promise<api.MutationResult>,
  onSuccess?: () => void
): Promise<void> {
  // One mutation at a time: a second key press or click while one runs would send it twice.
  if (state.busy) return;
  state.busy = true;
  boardEpoch++;
  setBanner(null);
  render();
  let parentId: string | null = null;
  let ok = false;
  try {
    const res = await fn();
    ok = true;
    onSuccess?.();
    parentId = await applyMutationEffects(affectedTaskId);
    if (res.warning) setBanner({ kind: "notice", text: res.warning });
  } catch (err) {
    setBanner({ kind: "error", text: errorText(err) });
  } finally {
    state.busy = false;
    boardEpoch++;
    refreshDomAfterMutation(affectedTaskId, parentId);
  }
  // The mutation wrote an event, and the board of the next poll is the one already on screen.
  if (ok && state.view === "activity") loadEvents();
}

function submitComment(): void {
  const id = sheetTaskId();
  if (!id) return;
  const text = state.commentDraft.trim();
  if (!text) {
    root.querySelector<HTMLTextAreaElement>('[data-role="comment-input"]')?.focus();
    return;
  }
  runMutation(id, () => api.postComment(id, text), () => { state.commentDraft = ""; });
}

function doMove(status: string): void {
  const id = sheetTaskId();
  if (!id) return;
  state.movePopoverOpen = false;
  runMutation(id, () => api.postMove(id, status));
}

// A verdict (pass, fail, done, send to AI, archive) on the open task. In a queue view the next
// task that waits opens afterwards, so the user works through the list without the mouse. The
// current task stays open when the verdict failed or the server sent a warning to read.
function runVerdict(fn: () => Promise<api.MutationResult>, opts: { stamp?: boolean } = {}): void {
  const id = sheetTaskId();
  if (!id || state.busy) return;
  const next = isQueueView(state.view) ? nextAfterVerdict(queueGroups() ?? [], state.expandedColumns, id) : null;
  let ok = false;
  // The draft belongs to the open task: the user can open another one while the request runs.
  runMutation(id, fn, () => { ok = true; if (state.openTaskId === id) state.commentDraft = ""; }).then(() => {
    if (!ok || state.banner || state.openTaskId !== id || !isQueueView(state.view)) return;
    if (opts.stamp) state.stampedId = id;
    if (next) { openTask(next); return; }
    // The last task of the list: the sheet closes when the task left the list.
    if (!queueIds(queueGroups() ?? [], state.expandedColumns).includes(id)) closeDrawer();
    else render();
  });
}

// Posts the text in the note box as a comment before `fn` runs. The draft is cleared as soon as the
// comment is in, so a retry after a refused action does not post it twice.
function withComment(id: string, fn: () => Promise<api.MutationResult>): () => Promise<api.MutationResult> {
  return async () => {
    const text = state.commentDraft.trim();
    if (!text) return fn();
    await api.postComment(id, text);
    if (state.openTaskId === id) state.commentDraft = "";
    try {
      return await fn();
    } catch (err) {
      // The comment is in although the action was refused: the sheet must show it.
      await applyMutationEffects(id).catch(() => {});
      throw err;
    }
  };
}

// The note box of the sheet holds the note for Pass and Fail.
export function resolvePassFailNote(status: string, commentDraft: string): { allowed: boolean; note: string } {
  return { allowed: status === "ready_for_manual_test", note: commentDraft.trim() };
}
function doPass(): void {
  const id = state.openTaskId;
  if (!id || !state.openTask) return;
  const { allowed, note } = resolvePassFailNote(state.openTask.data.status, state.commentDraft);
  if (!allowed) return;
  runVerdict(() => api.postPass(id, note));
}
function doFail(): void {
  const id = state.openTaskId;
  if (!id || !state.openTask) return;
  const { allowed, note } = resolvePassFailNote(state.openTask.data.status, state.commentDraft);
  if (!allowed) return;
  if (!note) {
    // The agent can only fix what the note names, so a fail without one is refused here.
    state.noteHint = true;
    if (!patchSheetDom()) render();
    root.querySelector<HTMLTextAreaElement>('[data-role="comment-input"]')?.focus();
    return;
  }
  runVerdict(() => api.postFail(id, note));
}
function doDone(): void {
  const id = state.openTaskId;
  if (!id || state.openTask?.data.status !== "ready_for_final_review") return;
  runVerdict(withComment(id, () => api.postDone(id)), { stamp: true });
}
// Send to AI and Archive: a move to a fixed status, offered for a task in the backlog.
function doVerdictMove(target: "ready_for_ai" | "archived"): void {
  const id = state.openTaskId;
  const task = state.openTask;
  if (!id || !task || task.data.status !== "backlog") return;
  if (!moveTargetStatuses(task.data.type, task.data.status).includes(target)) return;
  runVerdict(withComment(id, () => api.postMove(id, target)));
}
function doPriority(mode: "top" | "bottom"): void {
  const id = sheetTaskId();
  if (!id) return;
  runMutation(id, () => api.postPriority(id, { [mode]: true }));
}
// Destructive delete: confirm, DELETE via the API, then close the drawer and reload the board.
// deleteTask removes the task entirely (not a status change), so this can't use runMutation's
// single-task merge — the row no longer exists to refetch. If the API rejects with the "has N child
// task(s)" 400, offer a second confirm to retry with cascade.
async function doDelete(): Promise<void> {
  const id = sheetTaskId();
  if (!id || state.busy) return;
  if (!window.confirm(`Delete ${id}? This cannot be undone.`)) return;
  await deleteWithOptionalCascade(id, false);
}
async function deleteWithOptionalCascade(id: string, cascade: boolean): Promise<void> {
  state.busy = true;
  setBanner(null);
  render();
  try {
    await api.deleteTask(id, cascade);
    state.busy = false;
    closeDrawer();
    await loadBoard();
    ensureQueueSelection();
  } catch (err) {
    state.busy = false;
    const message = errorText(err);
    if (!cascade && /child task\(s\)/.test(message) && window.confirm(`${message}\n\nDelete ${id} and all of its subtasks?`)) {
      await deleteWithOptionalCascade(id, true);
      return;
    }
    setBanner({ kind: "error", text: message });
    render();
  }
}
// Destructive whole-project delete from the Projects overview: confirm, DELETE via the API, then
// reload BOTH stats (so the row vanishes from this view) AND the board (so the deleted project drops
// out of the board's project filter and columns too). Guards against the busy state like every other
// mutation, and surfaces any error via the existing banner pattern.
async function deleteProjectAction(name: string): Promise<void> {
  if (state.busy) return;
  if (!window.confirm(`Delete project "${name}" and all its tasks? This cannot be undone.`)) return;
  state.busy = true;
  boardEpoch++;
  setBanner(null);
  // If the deleted project was the active board filter, clear it — it no longer exists to filter by.
  if (state.projectFilter === name) { state.projectFilter = ""; saveUiPrefs(); state.seen = readSeen(); }
  render();
  try {
    await api.deleteProject(name);
    state.stats = await api.getStats(state.projectFilter || undefined);
    state.board = await api.getBoard(state.projectFilter || undefined);
  } catch (err) {
    setBanner({ kind: "error", text: errorText(err) });
  } finally {
    state.busy = false;
    render();
  }
}

function doCheck(section: "acceptance" | "test-plan", index: number): void {
  const taskId = sheetTaskId();
  if (!taskId || state.busy) return;
  // Optimistic UI: flip the checkbox immediately (avoids a visible flicker back to its pre-toggle
  // state while the mutation round-trips) and clear the optimistic flag once it settles either way.
  state.optimisticCheck = { section, index };
  runMutation(taskId, () => api.postCheck(taskId, section, index)).then(() => {
    state.optimisticCheck = null;
    refreshDomAfterMutation(taskId);
  });
}

function submitChecklistAdd(section: "acceptance" | "test-plan"): void {
  const id = sheetTaskId();
  const text = (section === "acceptance" ? state.criterionDraft : state.testPlanDraft).trim();
  if (!id || !text) return;
  runMutation(
    id,
    () => (section === "acceptance" ? api.postAddCriterion(id, text) : api.postAddTestPlanItem(id, text)),
    () => {
      if (section === "acceptance") state.criterionDraft = "";
      else state.testPlanDraft = "";
    }
  );
}

function submitRegression(): void {
  const id = sheetTaskId();
  if (!id) return;
  const { mode, title, command, expected } = state.regressionDraft;
  runMutation(
    id,
    () => api.postAddRegression(id, { mode, title, command, expected }),
    () => { state.regressionDraft = { mode: "manual", title: "", command: "", expected: "" }; }
  );
}

// Pure decision function for the Subtasks add/link form: "existing" mode links an already-existing
// task as this task's child (POST .../parent on the *child*, mirroring `aiqa link --parent`); "new"
// mode creates a fresh task pre-linked as a child (POST /api/tasks with parentId set). Exported so
// the mode/blank-input guard logic is unit-testable without a DOM or network.
export function resolveSubtaskAction(
  parentId: string,
  project: string,
  draft: SubtaskDraft
):
  | { kind: "noop" }
  | { kind: "link"; childId: string; parentId: string }
  | { kind: "create"; parentId: string; project: string; title: string; description: string } {
  if (draft.mode === "existing") {
    const childId = draft.existingId.trim();
    if (!childId) return { kind: "noop" };
    return { kind: "link", childId, parentId };
  }
  const title = draft.title.trim();
  if (!title) return { kind: "noop" };
  return { kind: "create", parentId, project, title, description: `Subtask of ${parentId}.` };
}

function submitSubtask(): void {
  const parentId = sheetTaskId();
  if (!parentId) return;
  const project = state.openTask?.data.project ?? "";
  const action = resolveSubtaskAction(parentId, project, state.subtaskDraft);
  if (action.kind === "noop") return;
  // Both branches below touch more than just the open (parent) task's own row — linking/creating a
  // child also changes the parent's childProgress count shown on its board card — so they pass
  // `null` and get the safe full board+search refetch rather than the single-task merge.
  if (action.kind === "link") {
    runMutation(
      null,
      () => api.postSetParent(action.childId, action.parentId),
      () => { state.subtaskDraft = { mode: "existing", title: "", existingId: "" }; }
    );
  } else {
    runMutation(
      null,
      () =>
        api.postNewTask({
          type: "feature",
          project: action.project,
          title: action.title,
          description: action.description,
          risk: "medium",
          regressionRequired: false,
          parentId: action.parentId,
          // The parent link already expresses the relation; skip the duplicate gate.
          dupNew: true,
        }),
      () => { state.subtaskDraft = { mode: "new", title: "", existingId: "" }; }
    );
  }
}

async function submitEvidence(file: File, caption: string): Promise<void> {
  const id = sheetTaskId();
  if (!id) return;
  await runMutation(id, async () => api.postAddEvidence(id, await file.arrayBuffer(), caption || undefined));
}

// ------------------------------------------------------------- new task --

function openNewTask(): void {
  focusBeforeDialog = document.activeElement as HTMLElement | null;
  state.newTaskOpen = true;
  state.newTaskForm = { ...NEW_TASK_DEFAULTS };
  state.newTaskBanner = null;
  state.newTaskDup = null;
  render();
}
function closeNewTask(): void {
  state.newTaskOpen = false;
  render();
  if (focusBeforeDialog && document.contains(focusBeforeDialog)) focusBeforeDialog.focus();
  focusBeforeDialog = null;
}
async function submitNewTask(dup: { dupReuse?: string; dupRelated?: string; dupNew?: boolean } = {}): Promise<void> {
  const type = root.querySelector<HTMLSelectElement>('[data-role="new-task-type"]')?.value ?? "bug";
  // The Project <select>'s raw value (an existing name, "", or the new-project sentinel). The
  // effective project is the typed new-project name when in new mode, else the selected option.
  const selectedProject = root.querySelector<HTMLSelectElement>('[data-role="new-task-project"]')?.value ?? "";
  const newProjectName = root.querySelector<HTMLInputElement>('[data-role="new-task-project-new"]')?.value.trim() ?? "";
  const project = selectedProject === NEW_PROJECT_SENTINEL ? newProjectName : selectedProject;
  const title = root.querySelector<HTMLInputElement>('[data-role="new-task-title"]')?.value.trim() ?? "";
  const description = root.querySelector<HTMLTextAreaElement>('[data-role="new-task-description"]')?.value.trim() ?? "";
  const risk = root.querySelector<HTMLSelectElement>('[data-role="new-task-risk"]')?.value ?? "medium";
  const regressionRequired = root.querySelector<HTMLInputElement>('[data-role="new-task-regression"]')?.checked ?? false;

  // Preserve what the operator typed across a failed submit — re-open with the same values instead
  // of resetting to NEW_TASK_DEFAULTS, so a validation error doesn't cost them their draft. Keep the
  // RAW select value (+ typed new-project name) so new-project mode survives the re-render.
  state.newTaskForm = { type: type as NewTaskForm["type"], project: selectedProject, newProjectName, title, description, risk, regressionRequired };
  state.newTaskBusy = true;
  state.newTaskBanner = null;
  state.newTaskDup = null;
  render();
  try {
    // "epic" in the Type dropdown maps to a normal feature task carrying role: "epic" (see
    // resolveNewTaskType / new.ts); every other value sends its type with no role.
    const { type: resolvedType, role } = resolveNewTaskType(type);
    const res = await api.postNewTask({
      type: resolvedType, project, title, description, risk, regressionRequired,
      ...(role ? { role } : {}),
      ...dup,
    });
    state.newTaskOpen = false;
    await loadBoard();
    // openTask clears the banner, so the notice goes in after it.
    await openTask(res.id);
    if (res.warning) setBanner({ kind: "notice", text: res.warning });
    else if (res.reused) setBanner({ kind: "notice", text: `Added as a comment on ${res.id}; no new task created.` });
  } catch (err) {
    if (err instanceof ApiError && err.candidates) state.newTaskDup = err.candidates;
    else state.newTaskBanner = { kind: "error", text: err instanceof Error ? err.message : String(err) };
  } finally {
    state.newTaskBusy = false;
    render();
  }
}

// --------------------------------------------------------------- palette --

// Explicit interface handed to palette-controller.ts — see PaletteHost. `state` is the same object
// reference throughout the module's lifetime (only its fields mutate), so building this once here
// (after goToView/openTask/render are declared, which function hoisting makes safe) keeps every
// call site below a simple one-line delegation instead of re-building the host object each time.
const paletteHost: PaletteHost = {
  state,
  allBoardTasks,
  render,
  goToView: (view) => goToView(view),
  openTask: (id) => { openTask(id); },
};
function openPalette(): void {
  paletteOpenImpl(paletteHost);
}
function closePalette(): void {
  paletteClose(paletteHost);
}

// ------------------------------------------------------------------ nav --

const VIEW_TO_HASH: Record<ViewName, string> = {
  inbox: "#/", activity: "#/activity", backlog: "#/backlog", board: "#/board",
  search: "#/search", stats: "#/stats", projects: "#/projects", papercuts: "#/papercuts",
};
const HASH_TO_VIEW = Object.fromEntries(Object.entries(VIEW_TO_HASH).map(([view, hash]) => [hash, view])) as Record<string, ViewName>;
const TASK_HASH_RE = /^#\/task\/([^/]+)$/;

function goToView(view: ViewName, opts: { syncHash?: boolean } = { syncHash: true }): void {
  if (view !== state.view) {
    // Leaving Activity: what was on screen counts as seen from now on.
    if (state.view === "activity") state.seen = readSeen() ?? state.seen;
    clearOpenTask();
    state.view = view;
  }
  if (opts.syncHash !== false && location.hash !== VIEW_TO_HASH[view]) location.hash = VIEW_TO_HASH[view];
  if (view === "search") { state.searchResults = state.searchResults ?? []; }
  if (view === "stats") loadStats();
  // The projects overview is built from the same stats payload — load it if we don't already have it.
  if (view === "projects" && !state.stats) loadStats();
  if (view === "papercuts") loadPapercuts();
  if (view === "activity") loadEvents();
  render();
  ensureQueueSelection();
}

window.addEventListener("hashchange", () => {
  const hash = location.hash;
  const taskMatch = hash.match(TASK_HASH_RE);
  if (taskMatch) {
    if (state.openTaskId !== taskMatch[1]) openTask(taskMatch[1], { syncHash: false });
    return;
  }
  const view = HASH_TO_VIEW[hash] ?? "inbox";
  if (view !== state.view) goToView(view, { syncHash: false });
  else if (state.openTaskId && !isQueueView(view)) closeDrawer({ syncHash: false });
});

// -------------------------------------------------------- event handling --

root.addEventListener("click", (ev) => {
  const el = (ev.target as HTMLElement).closest<HTMLElement>("[data-action]");
  if (!el) return;
  const action = el.dataset.action!;
  switch (action) {
    case "nav":
      // The links carry a real href for "open in new tab"; a plain click stays in the page.
      ev.preventDefault();
      goToView(el.dataset.view as ViewName);
      break;
    case "activity-filter":
      state.activityFilter = el.dataset.filter as ActivityFilter;
      render();
      break;
    case "open-task":
      openTask(el.dataset.id!);
      break;
    case "toggle-column": {
      const status = el.dataset.status!;
      if (state.collapsedColumns.has(status)) state.collapsedColumns.delete(status);
      else state.collapsedColumns.add(status);
      saveUiPrefs();
      render();
      break;
    }
    case "show-more-column": {
      // Session-only: lifts the row cap of this one board column or queue group.
      state.expandedColumns.add(el.dataset.status!);
      render();
      break;
    }
    case "toggle-lane": {
      const lane = el.dataset.lane!;
      if (state.collapsedLanes.has(lane)) state.collapsedLanes.delete(lane);
      else state.collapsedLanes.add(lane);
      saveUiPrefs();
      render();
      break;
    }
    case "toggle-hide-done":
      state.hideOldDone = !state.hideOldDone;
      saveUiPrefs();
      render();
      break;
    case "close-drawer":
      closeDrawer();
      break;
    case "open-move-popover":
      state.movePopoverOpen = !state.movePopoverOpen;
      render();
      break;
    case "do-move":
      doMove(el.dataset.status!);
      break;
    case "submit-comment":
      submitComment();
      break;
    case "do-pass":
      doPass();
      break;
    case "do-fail":
      doFail();
      break;
    case "do-done":
      doDone();
      break;
    case "do-send-ai":
      doVerdictMove("ready_for_ai");
      break;
    case "do-archive":
      doVerdictMove("archived");
      break;
    case "do-priority":
      doPriority(el.dataset.mode as "top" | "bottom");
      break;
    case "do-delete":
      doDelete();
      break;
    case "do-check":
      doCheck(el.dataset.section as "acceptance" | "test-plan", Number(el.dataset.index));
      break;
    case "add-criterion":
      submitChecklistAdd("acceptance");
      break;
    case "add-testplan-item":
      submitChecklistAdd("test-plan");
      break;
    case "add-regression":
      submitRegression();
      break;
    case "add-subtask":
      submitSubtask();
      break;
    case "dismiss-banner":
      setBanner(null);
      render();
      break;
    case "open-lightbox": {
      if (document.querySelector(".lightbox")) break;
      const overlay = document.createElement("div");
      overlay.className = "lightbox";
      const img = document.createElement("img");
      img.src = el.dataset.src ?? "";
      img.alt = "evidence";
      overlay.appendChild(img);
      // The lightbox sits outside the root, so the root's click handler does not see it.
      overlay.addEventListener("click", () => overlay.remove());
      document.body.appendChild(overlay);
      break;
    }
    case "open-palette":
      openPalette();
      break;
    case "close-palette":
      closePalette();
      break;
    case "palette-goto":
      state.paletteOpen = false;
      goToView(el.dataset.view as ViewName);
      break;
    case "palette-open-task":
      state.paletteOpen = false;
      openTask(el.dataset.id!);
      break;
    case "open-help":
      state.helpOpen = true;
      render();
      break;
    case "close-help":
      state.helpOpen = false;
      render();
      break;
    case "open-new-task":
      openNewTask();
      break;
    case "close-new-task":
      closeNewTask();
      break;
    case "submit-new-task":
      submitNewTask();
      break;
    case "dup-reuse":
      submitNewTask({ dupReuse: el.dataset.id });
      break;
    case "dup-related":
      submitNewTask({ dupRelated: el.dataset.id });
      break;
    case "dup-new":
      submitNewTask({ dupNew: true });
      break;
    case "delete-project":
      deleteProjectAction(el.dataset.project!);
      break;
    case "pc-toggle": {
      const id = el.dataset.id!;
      if (!state.papercutExpanded.delete(id)) state.papercutExpanded.add(id);
      render();
      break;
    }
    case "pc-resolve":
    case "pc-ignore":
    case "pc-promote":
      papercutAction(action.slice(3), el.dataset.id!, el.dataset.type);
      break;
  }
});

// --------------------------------------------------------- drag-and-drop --
//
// Wiring, state, and pure decision logic all live in dragdrop.ts now — this just installs the
// listeners against `root` with the narrow DragDropHost interface it needs back into this module's
// state/mutation machinery. resolveDropAction and nextBoardSelection are re-exported above for
// existing consumers (test/server/ui/main.test.ts).

installDragAndDrop(root, {
  allBoardTasks,
  runMutation,
  // Same banner state/render() pattern withErrorBanner uses above -- an illegal drop never
  // touches runMutation, so it needs its own direct path to surface the reason.
  showError: (text) => {
    setBanner({ kind: "error", text });
    render();
  },
  announce,
});

root.addEventListener("keydown", (ev) => {
  const pcMsg = (ev.target as HTMLElement).closest<HTMLElement>('.pc-message[data-action="pc-toggle"]');
  if (pcMsg && (ev.key === "Enter" || ev.key === " ")) {
    ev.preventDefault();
    pcMsg.click();
    return;
  }
  const thumb = (ev.target as HTMLElement).closest<HTMLElement>(".evidence-thumb");
  if (thumb && (ev.key === "Enter" || ev.key === " ")) {
    ev.preventDefault();
    thumb.click();
    return;
  }
  const card = (ev.target as HTMLElement).closest<HTMLElement>('.card[data-action="open-task"]');
  if (!card) return;
  if (ev.key === "Enter" || ev.key === " ") {
    ev.preventDefault();
    openTask(card.dataset.id!);
  }
});

// Moves real DOM focus onto the card matching state.boardSelected after a keyboard-driven
// selection change has already re-rendered the board — a render() rebuilds every card node from
// scratch, so nothing keeps focus on the "same" card across it without this.
function focusSelectedCard(): void {
  if (state.view !== "board" || state.groupBy !== "none" || !state.boardSelected) return;
  const cols = visualColumns(boardView(), state.sortKey);
  const task = cols[state.boardSelected.col]?.tasks[state.boardSelected.row];
  if (!task) return;
  root.querySelector<HTMLElement>(`.card[data-id="${task.id}"]`)?.focus();
}

// Tab (or a click) landing directly on a card, from outside the roving-tabindex scheme's own
// keyboard nav, must still update which card is "selected" so the cursor doesn't silently
// desync from real focus. Delegated on `root` (matching the keydown listener's own delegation
// style above) rather than a listener per card. Only the two affected cards' tabindex attributes
// are patched directly — a full render() here would steal the focus this handler is reacting to.
root.addEventListener("focusin", (ev) => {
  if (state.view !== "board" || state.groupBy !== "none" || !state.board) return;
  const card = (ev.target as HTMLElement).closest<HTMLElement>(".card[data-id]");
  if (!card) return;
  const id = card.dataset.id!;
  const cols = visualColumns(boardView(), state.sortKey);
  let pos: BoardSelection = null;
  for (let ci = 0; ci < cols.length; ci++) {
    const ri = cols[ci].tasks.findIndex((t) => t.id === id);
    if (ri !== -1) { pos = { col: ci, row: ri }; break; }
  }
  if (!pos || (state.boardSelected?.col === pos.col && state.boardSelected?.row === pos.row)) return;
  if (state.boardSelected) {
    const prevTask = cols[state.boardSelected.col]?.tasks[state.boardSelected.row];
    if (prevTask) root.querySelector<HTMLElement>(`.card[data-id="${prevTask.id}"]`)?.setAttribute("tabindex", "-1");
  }
  card.setAttribute("tabindex", "0");
  state.boardSelected = pos;
});

document.addEventListener("keydown", (ev) => {
  const target = ev.target as HTMLElement;
  const typing = target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.tagName === "SELECT";

  // A floating lightbox sits on top of everything and owns the keyboard: Escape closes only it,
  // and no key reaches the task behind it.
  const lightbox = document.querySelector(".lightbox");
  if (lightbox) {
    if (ev.key === "Escape") lightbox.remove();
    return;
  }

  // Cmd/Ctrl+K opens the palette from anywhere, even while typing — except while the new-task
  // modal is open, where it must be a no-op so it doesn't interfere with an in-progress form.
  if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") {
    if (state.newTaskOpen) return;
    ev.preventDefault();
    if (state.paletteOpen) closePalette();
    else openPalette();
    return;
  }

  if (handlePaletteKeydown(ev, paletteHost)) return;

  if (state.helpOpen) {
    if (ev.key === "Escape" || ev.key === "?") { state.helpOpen = false; render(); }
    return;
  }

  // Never hijack keys while the operator types in a field. Esc leaves the field, so that the
  // single-key shortcuts work again.
  if (typing) {
    if (ev.key === "Escape") target.blur();
    return;
  }

  if (ev.key === "Escape") {
    if (state.newTaskOpen) closeNewTask();
    else if (state.movePopoverOpen) { state.movePopoverOpen = false; render(); }
    else if (state.openTask) closeDrawer();
    return;
  }
  if (state.newTaskOpen) return; // the form owns the keyboard
  if (ev.key === "?") {
    state.helpOpen = true;
    render();
    return;
  }
  if (ev.metaKey || ev.ctrlKey || ev.altKey) return; // leave browser shortcuts alone

  if (state.pendingGChord) {
    state.pendingGChord = false;
    const view = ({ i: "inbox", a: "activity", l: "backlog", b: "board", s: "search", t: "stats", p: "projects", x: "papercuts" } as Record<string, ViewName>)[ev.key];
    if (view) {
      // Without this, the chord's second key types into a field that the new view focuses.
      ev.preventDefault();
      goToView(view);
    }
    return;
  }
  if (ev.key === "g") {
    state.pendingGChord = true;
    setTimeout(() => (state.pendingGChord = false), 800);
    return;
  }

  const queue = isQueueView(state.view);
  if (ev.key === "c" && (queue || !state.openTask)) {
    ev.preventDefault();
    openNewTask();
    return;
  }

  if (queue && (ev.key === "j" || ev.key === "k")) {
    const ids = queueIds(queueGroups() ?? [], state.expandedColumns);
    if (ids.length === 0) return;
    const at = state.openTaskId ? ids.indexOf(state.openTaskId) : -1;
    const target = at === -1 ? ids[0] : ids[Math.min(ids.length - 1, Math.max(0, at + (ev.key === "j" ? 1 : -1)))];
    ev.preventDefault();
    if (target !== state.openTaskId) openTask(target);
    return;
  }

  if (state.openTask) {
    // A held key repeats. It must not give the verdict on the next task too.
    if (ev.repeat) return;
    const status = state.openTask.data.status;
    const key = ev.key;
    if (key === "m") { ev.preventDefault(); state.movePopoverOpen = !state.movePopoverOpen; render(); }
    else if (key === "n") {
      // preventDefault BEFORE focusing: without it, the still-in-flight keydown's default text
      // insertion targets the newly-focused textarea and types a literal "n" into it.
      ev.preventDefault();
      root.querySelector<HTMLTextAreaElement>('[data-role="comment-input"]')?.focus();
    }
    else if (key === "p" && status === "ready_for_manual_test") { ev.preventDefault(); doPass(); }
    else if (key === "f" && status === "ready_for_manual_test") { ev.preventDefault(); doFail(); }
    else if (key === "d" && status === "ready_for_final_review") { ev.preventDefault(); doDone(); }
    else if (key === "a" && status === "backlog") { ev.preventDefault(); doVerdictMove("ready_for_ai"); }
    else if (key === "e" && status === "backlog") { ev.preventDefault(); doVerdictMove("archived"); }
    else if (key === "t" && status === "backlog") { ev.preventDefault(); doPriority("top"); }
    return;
  }

  // Board keyboard nav (Enter to open the selected card, j/k/h/l selection) is built on the flat
  // single-status columns and has no equivalent in the epic swimlane grid — skip it entirely in
  // epic mode. A focused card's own Enter/Space still opens it via the root keydown listener above.
  if (state.view === "board" && state.board && state.groupBy === "none") {
    const cols = visualColumns(boardView(), state.sortKey);
    if (cols.length === 0) return;
    if (ev.key === "Enter") {
      ev.preventDefault();
      const sel = state.boardSelected ?? { col: 0, row: 0 };
      const task = cols[sel.col]?.tasks[sel.row];
      if (task) openTask(task.id);
      return;
    }
    const NAV_KEYS = new Set(["j", "k", "h", "l", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
    if (!NAV_KEYS.has(ev.key)) return;
    ev.preventDefault();
    state.boardSelected = nextBoardSelection(ev.key, state.boardSelected, cols);
    render();
    focusSelectedCard();
  }
});

// ------------------------------------------------------ live board polling --
//
// Tasks change from outside this tab (the CLI, other agents, other browser tabs all mutate the same
// ~/.aiqa workspace), so the only way this view learns about those is to poll. A 3s interval is the
// lazy-correct choice here since changes originate outside the server too; SSE is the upgrade path
// if this ever feels laggy.

// Structural (JSON) compare so an unchanged poll never triggers a re-render — and therefore never
// causes flicker or a scroll reset. Exported for unit testing.
export function boardChanged(a: BoardData | null, b: BoardData | null): boolean {
  if (a === b) return false;
  if (!a || !b) return true;
  return JSON.stringify(a) !== JSON.stringify(b);
}

async function pollBoard(): Promise<void> {
  // Skip whenever a re-render would clobber an in-progress interaction: while a mutation is in
  // flight, a dialog is open, the user types, the view shows no board data, or the tab is hidden.
  const view = state.view;
  const active = document.activeElement as HTMLElement | null;
  if (
    state.busy ||
    state.paletteOpen ||
    state.helpOpen ||
    state.newTaskOpen ||
    (state.openTask && !isQueueView(view)) ||
    !(isQueueView(view) || view === "board" || view === "activity") ||
    (active && ["INPUT", "TEXTAREA", "SELECT"].includes(active.tagName)) ||
    document.hidden
  ) {
    return;
  }
  const epoch = boardEpoch;
  try {
    const next = await api.getBoard(state.projectFilter || undefined);
    if (epoch !== boardEpoch || !boardChanged(state.board, next)) return;
    // The first load failed and this poll is the first answer: its error no longer holds.
    const firstAnswer = state.board === null;
    if (firstAnswer) state.banner = null;
    state.board = next;
    // Keep the keyboard selection only if it still points at a real card, else clear it.
    if (state.boardSelected) {
      const cols = visualColumns(boardView(), state.sortKey);
      if (!cols[state.boardSelected.col]?.tasks[state.boardSelected.row]) state.boardSelected = null;
    }
    // The open task of a queue view changed from outside (an agent, the CLI): show its new state.
    const open = state.openTask;
    const row = open && allBoardTasks().find((t) => t.id === open.data.id);
    if (open && row && row.updated_at !== open.data.updated_at) {
      const fresh = await api.getTask(open.data.id);
      if (state.openTaskId === open.data.id && !state.busy) state.openTask = fresh;
    }
    // Scroll and focus survive the re-render: render() carries them over.
    render();
    if (firstAnswer) ensureQueueSelection();
    loadEvents();
  } catch {
    // A transient poll failure must be silent — never show a banner or stop the interval.
  }
}

// ------------------------------------------------------------------ boot --

const initialTaskMatch = location.hash.match(TASK_HASH_RE);
state.view = HASH_TO_VIEW[location.hash] ?? "inbox";
loadUiPrefs(); // apply persisted prefs before the first render + board load use them
state.seen = readSeen();
render();
loadBoard().then(ensureQueueSelection);
loadEvents();
if (state.view === "stats" || state.view === "projects") loadStats();
if (state.view === "papercuts") loadPapercuts();
if (initialTaskMatch) openTask(initialTaskMatch[1], { syncHash: false });

// Remembers which disclosures of the sheet are open. `toggle` does not bubble, hence the capture.
root.addEventListener(
  "toggle",
  (ev) => {
    const el = ev.target as HTMLDetailsElement;
    const key = el.dataset?.more;
    if (!key) return;
    if (!el.open) { state.moreOpen.delete(key); return; }
    state.moreOpen.add(key);
    if (key === "details" && state.openTaskId && !state.openTaskGit) loadTaskGit(state.openTaskId);
  },
  true
);

// Start/stop the live poll's timer itself (not just skip its fetch — see pollBoard's own
// document.hidden guard above) so a backgrounded tab stops waking up every 3s at all, and picks
// the poll back up the moment the tab is visible again. `.unref()` (Node/Bun timers) lets a test
// process still exit cleanly; it's absent on the browser's numeric timer id, where the optional
// call simply no-ops.
let pollTimer: { unref?: () => void } | null = null;

function startPoll(): void {
  if (pollTimer !== null) return;
  pollTimer = setInterval(pollBoard, 3000) as unknown as { unref?: () => void };
  if (typeof pollTimer.unref === "function") pollTimer.unref();
}

function stopPoll(): void {
  if (pollTimer === null) return;
  clearInterval(pollTimer as unknown as number);
  pollTimer = null;
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) stopPoll();
  else startPoll();
});

startPoll();
