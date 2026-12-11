import type { TaskSummary } from "../api";
import { escapeHtml } from "../util";
import type { SidebarView } from "./sidebar";

export type PaletteItem =
  | { kind: "task"; task: TaskSummary }
  | { kind: "goto"; label: string; view: SidebarView };

type LowerIndexEntry = { task: TaskSummary; idLower: string; titleLower: string };

// filterPaletteItems runs on every keystroke while the palette is open (main.ts's render() re-runs
// it too), and `.toLowerCase()`-ing every task's id+title on every one of those calls was the whole
// cost of PERF-12 (~120ms/keystroke over ~1130 tasks) -- the DOM patch itself was cheap. `tasks`
// comes from a stable array reference for as long as the board hasn't reloaded (main.ts's
// allBoardTasks() memoizes its flatMap by board reference), so a WeakMap keyed on that array
// identity means the lowercasing only happens once per board load, not once per keystroke.
const lowerIndexCache = new WeakMap<TaskSummary[], LowerIndexEntry[]>();

function lowerIndexFor(tasks: TaskSummary[]): LowerIndexEntry[] {
  let index = lowerIndexCache.get(tasks);
  if (!index) {
    index = tasks.map((task) => ({ task, idLower: task.id.toLowerCase(), titleLower: task.title.toLowerCase() }));
    lowerIndexCache.set(tasks, index);
  }
  return index;
}

export function filterPaletteItems(query: string, tasks: TaskSummary[]): PaletteItem[] {
  const gotoItems: PaletteItem[] = [
    { kind: "goto", label: "Go to Inbox", view: "inbox" },
    { kind: "goto", label: "Go to Activity", view: "activity" },
    { kind: "goto", label: "Go to Backlog", view: "backlog" },
    { kind: "goto", label: "Go to Board", view: "board" },
    { kind: "goto", label: "Go to Search", view: "search" },
    { kind: "goto", label: "Go to Papercuts", view: "papercuts" },
    { kind: "goto", label: "Go to Projects", view: "projects" },
    { kind: "goto", label: "Go to Stats", view: "stats" },
  ];
  const q = query.trim().toLowerCase();
  if (!q) return [...gotoItems, ...tasks.slice(0, 20).map((task): PaletteItem => ({ kind: "task", task }))];
  const matchingTasks = lowerIndexFor(tasks)
    .filter((entry) => entry.idLower.includes(q) || entry.titleLower.includes(q))
    .slice(0, 20)
    .map((entry): PaletteItem => ({ kind: "task", task: entry.task }));
  const matchingGoto = gotoItems.filter((g) => g.kind === "goto" && g.label.toLowerCase().includes(q));
  return [...matchingGoto, ...matchingTasks];
}

// Standard ARIA combobox (the input) + listbox (the results) pattern: PALETTE_LISTBOX_ID is fixed
// (only one palette is ever open at a time) so the input's aria-controls and the results
// container's id always agree without threading an id through both render sites separately.
const PALETTE_LISTBOX_ID = "palette-listbox";
const paletteItemId = (i: number): string => `palette-item-${i}`;

export function renderPalette(query: string, items: PaletteItem[], activeIndex: number): string {
  const rows = items
    .map((item, i) => {
      const active = i === activeIndex;
      const optionAttrs = `id="${paletteItemId(i)}" role="option" aria-selected="${active}"`;
      if (item.kind === "goto") {
        return `<div class="palette-item${active ? " active" : ""}" ${optionAttrs} data-action="palette-goto" data-view="${item.view}" data-index="${i}">
          <span class="ptitle">${escapeHtml(item.label)}</span>
        </div>`;
      }
      return `<div class="palette-item${active ? " active" : ""}" ${optionAttrs} data-action="palette-open-task" data-id="${escapeHtml(item.task.id)}" data-index="${i}">
        <span class="pid mono">${escapeHtml(item.task.id)}</span>
        <span class="ptitle">${escapeHtml(item.task.title)}</span>
      </div>`;
    })
    .join("");
  // No item to point at in the empty-results state -- aria-activedescendant naming a nonexistent
  // id would be worse than omitting it (a screen reader announcing a dangling reference).
  const activeDescendant = items.length ? ` aria-activedescendant="${paletteItemId(activeIndex)}"` : "";
  return `
    <div class="palette-overlay" data-action="close-palette">
      <div class="palette" data-action="noop" data-role="palette-panel">
        <input class="palette-input" data-role="palette-input" type="text" placeholder="Jump to a task, or go to a view…" value="${escapeHtml(query)}" autofocus
          role="combobox" aria-expanded="true" aria-autocomplete="list" aria-controls="${PALETTE_LISTBOX_ID}"${activeDescendant} />
        <div class="palette-results" id="${PALETTE_LISTBOX_ID}" role="listbox">${items.length ? rows : `<div class="palette-empty">No matches.</div>`}</div>
      </div>
    </div>`;
}
