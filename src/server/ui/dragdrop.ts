// -------------------------------------------------------- drag-and-drop --
//
// Native HTML5 DnD (no dependency) for the board's card-column dragging, plus the j/k/h/l board
// keyboard-nav selection math. Extracted out of main.ts as a self-contained module: the pure
// decision functions (resolveDropAction, nextBoardSelection) have no DOM dependency at all and are
// unit-tested directly; the DOM wiring (installDragAndDrop) only needs a narrow explicit interface
// back into main.ts's state/mutation machinery (DragDropHost below) rather than importing main.ts's
// internals directly.
//
// A dragged card triggers the exact same move mutation the click/keyboard "Move" flow uses
// (host.runMutation -> api.postMove -> the hardened /api/tasks/:id/move endpoint) — there is no
// parallel write path, except for drops onto "done" which go through host.runMutation -> api.postDone
// (the same done-gate the "Done" button uses), since a plain move onto "done" is not a valid
// transition. Visual feedback (lifted card, drop-target column highlight) is applied by toggling
// classes directly on the live DOM nodes rather than through state + render(), so an in-progress
// native drag gesture is never interrupted by a re-render; a full render() only happens once
// runMutation settles (success or failure), same as any other move.

import * as api from "./api";
import type { TaskSummary } from "./api";
import type { BoardSelection } from "./views/board";
// Phase 10 workflow-awareness: workflow.ts is the zero-dependency pure module (see its own header
// comment) that both the CLI and this browser bundle can safely import -- it's how drag-drop knows
// which drops are legal for a given task's KIND without pulling in bun:sqlite/node:fs.
import { workflowFor, isLegalTransition, legalTargets, statusesFor } from "../../core/workflow";
import { statusLabel } from "./util";

export function resolveDropAction(
  id: string | undefined,
  status: string | undefined,
  tasks: TaskSummary[]
):
  | { kind: "noop" }
  | { kind: "move"; id: string; status: string }
  | { kind: "done"; id: string }
  | { kind: "illegal"; reason: string } {
  if (!id || !status) return { kind: "noop" };
  const dragged = tasks.find((t) => t.id === id);
  if (dragged && dragged.status === status) return { kind: "noop" };
  if (status === "done") return { kind: "done", id };
  // Only a task we actually found in `tasks` (and therefore know the kind/workflow of) can be
  // checked against the workflow edge graph. An id we don't recognize falls straight through to
  // "move" below, same as before workflow-awareness existed -- the server-side move endpoint is
  // the real gate for anything bogus, this is just a UI-level courtesy to stop an obviously-wrong
  // drop before it round-trips.
  if (dragged) {
    const workflow = workflowFor(dragged.type);
    if (!isLegalTransition(workflow, dragged.status, status)) {
      const reason = statusesFor(workflow).includes(status)
        ? `"${status}" isn't reachable from "${dragged.status}" in the ${workflow} workflow. Legal targets from here: ${legalTargets(workflow, dragged.status).join(", ") || "none"}.`
        : `"${status}" isn't part of the ${workflow} workflow that ${dragged.type} tasks use.`;
      return { kind: "illegal", reason };
    }
  }
  return { kind: "move", id, status };
}

// Real arrow keys are equivalents of the h/j/k/l vim-style keys below — same math, just reached
// via ArrowLeft/ArrowDown/ArrowUp/ArrowRight too, so board nav doesn't require vim muscle memory.
// Human-readable aria-live text for a successful drag-drop move/done -- extracted as a pure
// function (rather than inlined at the call site) so its wording is unit-testable without a DOM.
export function dropAnnouncementText(action: { kind: "move"; id: string; status: string } | { kind: "done"; id: string }): string {
  return action.kind === "done" ? `${action.id} marked done` : `${action.id} moved to ${statusLabel(action.status)}`;
}

export function nextBoardSelection(
  key: string,
  current: BoardSelection,
  cols: { status: string; tasks: TaskSummary[] }[]
): BoardSelection {
  if (cols.length === 0) return current;
  const hadSelection = current != null;
  let { col, row } = current ?? { col: 0, row: 0 };
  if (key === "j" || key === "ArrowDown") {
    if (hadSelection) row = Math.max(0, Math.min(cols[col].tasks.length - 1, row + 1));
  } else if (key === "k" || key === "ArrowUp") {
    if (hadSelection) row = Math.max(0, row - 1);
  } else if (key === "h" || key === "ArrowLeft") {
    col = Math.max(0, col - 1);
    row = Math.min(row, Math.max(0, cols[col].tasks.length - 1));
  } else if (key === "l" || key === "ArrowRight") {
    col = Math.min(cols.length - 1, col + 1);
    row = Math.min(row, Math.max(0, cols[col].tasks.length - 1));
  } else {
    return current;
  }
  return { col, row };
}

// Explicit interface main.ts hands in — the only state/behavior this module needs back from the
// host module, so the drag/drop wiring never reaches into main.ts's internals directly.
export interface DragDropHost {
  allBoardTasks: () => TaskSummary[];
  runMutation: (
    affectedTaskId: string | null,
    fn: () => Promise<api.MutationResult>,
    onSuccess?: () => void
  ) => void;
  // Surfaces an illegal-drop reason as the same error banner every other failed mutation uses,
  // without firing any request at all -- an illegal drop is caught before it ever reaches
  // runMutation, so there is no mutation to report failure FROM.
  showError: (text: string) => void;
  // Aria-live announcement for a screen-reader user -- a successful move/done never raises a
  // banner (nothing visibly changes besides the card moving columns), so this is the only signal
  // they get that the drop actually happened.
  announce: (text: string) => void;
}

let dragOverColumn: HTMLElement | null = null;

// The dragged card's task id, tracked outside `dataTransfer` because `dataTransfer.getData()` is
// only readable at `drop` time in real browsers -- reading it during `dragover` (which is where we
// need to know "is THIS column a legal target for the task being dragged") always returns "". Set
// on `dragstart`, read (via host.allBoardTasks()) on every `dragover`, cleared on `dragend`.
let draggedTaskId: string | null = null;

export function clearDragOverHighlight(): void {
  dragOverColumn?.classList.remove("drag-over");
  dragOverColumn = null;
}

// Wires the board's drag-and-drop event listeners onto `root`. Call once at boot, same as the rest
// of main.ts's top-level event wiring.
export function installDragAndDrop(root: HTMLElement, host: DragDropHost): void {
  root.addEventListener("dragstart", (ev) => {
    const card = (ev.target as HTMLElement).closest<HTMLElement>(".card[data-id]");
    if (!card) return;
    card.classList.add("card--dragging");
    ev.dataTransfer?.setData("text/plain", card.dataset.id!);
    if (ev.dataTransfer) ev.dataTransfer.effectAllowed = "move";
    draggedTaskId = card.dataset.id ?? null;
  });

  root.addEventListener("dragend", (ev) => {
    (ev.target as HTMLElement).closest<HTMLElement>(".card[data-id]")?.classList.remove("card--dragging");
    clearDragOverHighlight();
    draggedTaskId = null;
  });

  root.addEventListener("dragover", (ev) => {
    const col = (ev.target as HTMLElement).closest<HTMLElement>(".column, .epic-cell");
    if (!col) return;
    // Resolve legality against the id captured at dragstart (see draggedTaskId's comment above) --
    // dataTransfer itself is unreadable here. A noop/move/done outcome gets the normal
    // preventDefault + highlight treatment; an illegal outcome gets neither, so the browser shows
    // its native "not allowed" cursor and the column never lights up as a drop target.
    const action = resolveDropAction(draggedTaskId ?? undefined, col.dataset.status, host.allBoardTasks());
    if (action.kind === "illegal") {
      if (dragOverColumn === col) clearDragOverHighlight();
      return;
    }
    ev.preventDefault(); // required for the element to become a valid drop target
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = "move";
    if (dragOverColumn !== col) {
      clearDragOverHighlight();
      col.classList.add("drag-over");
      dragOverColumn = col;
    }
  });

  root.addEventListener("dragleave", (ev) => {
    const col = (ev.target as HTMLElement).closest<HTMLElement>(".column, .epic-cell");
    if (!col || col !== dragOverColumn) return;
    const related = ev.relatedTarget as Node | null;
    if (!related || !col.contains(related)) clearDragOverHighlight();
  });

  root.addEventListener("drop", (ev) => {
    const col = (ev.target as HTMLElement).closest<HTMLElement>(".column, .epic-cell");
    clearDragOverHighlight();
    if (!col) return;
    ev.preventDefault();
    const id = ev.dataTransfer?.getData("text/plain");
    const status = col.dataset.status;
    const action = resolveDropAction(id, status, host.allBoardTasks());
    if (action.kind === "noop") return;
    if (action.kind === "illegal") {
      // No request at all -- an illegal drop never reaches runMutation, it's rejected purely on
      // the client-side workflow graph before any network round-trip.
      host.showError(action.reason);
      return;
    }
    // Same mutation pipeline as doMove: busy flag, board reload, and error-banner-on-failure are all
    // handled by runMutation — a rejected move (e.g. the done-gate blocking a direct drop onto
    // "done") surfaces via the existing banner and the card simply never left its column.
    const announceSuccess = () => host.announce(dropAnnouncementText(action));
    if (action.kind === "done") host.runMutation(action.id, () => api.postDone(action.id), announceSuccess);
    else host.runMutation(action.id, () => api.postMove(action.id, action.status), announceSuccess);
  });
}
