// ------------------------------------------------------------- command palette --
//
// Open/close/filter/activate logic for the ⌘K command palette, extracted out of main.ts. The
// palette's HTML rendering stays in views/palette.ts (out of scope here) and in main.ts's render()
// — this module only owns the *behavior*: opening/closing the overlay, tracking the query and
// active-index as the operator types or arrows through results, and activating whatever's selected.
//
// Like dragdrop.ts, this module never reaches into main.ts's internals directly — it's handed an
// explicit PaletteHost carrying just the slice of state and the callbacks (render/navigation) it
// needs, so the interface between the two modules stays narrow and obvious.

import type { TaskSummary } from "./api";
import { filterPaletteItems } from "./views/palette";
import type { SidebarView } from "./views/sidebar";

export type PaletteView = SidebarView;

export interface PaletteState {
  paletteOpen: boolean;
  paletteQuery: string;
  paletteActiveIndex: number;
}

export interface PaletteHost {
  state: PaletteState;
  allBoardTasks: () => TaskSummary[];
  render: () => void;
  goToView: (view: PaletteView) => void;
  openTask: (id: string) => void;
}

export function openPalette(host: PaletteHost): void {
  host.state.paletteOpen = true;
  host.state.paletteQuery = "";
  host.state.paletteActiveIndex = 0;
  host.render();
}

export function closePalette(host: PaletteHost): void {
  host.state.paletteOpen = false;
  host.render();
}

export function activatePaletteSelection(host: PaletteHost): void {
  const items = filterPaletteItems(host.state.paletteQuery, host.allBoardTasks());
  const item = items[host.state.paletteActiveIndex];
  if (!item) return;
  host.state.paletteOpen = false;
  if (item.kind === "goto") host.goToView(item.view);
  else host.openTask(item.task.id);
}

// Wires the palette's search input (focus + input listener) once it's in the live DOM — called from
// render() right after the palette overlay's HTML has been injected, exactly like the original
// inline block in main.ts did.
export function wirePaletteInput(root: ParentNode, host: PaletteHost): void {
  if (!host.state.paletteOpen) return;
  const input = root.querySelector<HTMLInputElement>('[data-role="palette-input"]');
  input?.focus();
  input?.addEventListener("input", () => {
    host.state.paletteQuery = input.value;
    host.state.paletteActiveIndex = 0;
    host.render();
  });
}

// Handles a document-level keydown while the palette is open: Escape closes it, Up/Down move the
// active selection (clamped to the filtered item count), Enter activates the current selection, and
// any other key is simply swallowed (matches the original inline behavior, which never let a keydown
// fall through to the rest of main.ts's handler while the palette was open). Returns true if the
// palette consumed the event (i.e. the palette was open at all), so the caller knows not to keep
// processing it.
export function handlePaletteKeydown(ev: KeyboardEvent, host: PaletteHost): boolean {
  if (!host.state.paletteOpen) return false;
  if (ev.key === "Escape") {
    closePalette(host);
    return true;
  }
  if (ev.key === "ArrowDown") {
    ev.preventDefault();
    const count = filterPaletteItems(host.state.paletteQuery, host.allBoardTasks()).length;
    host.state.paletteActiveIndex = Math.min(host.state.paletteActiveIndex + 1, Math.max(0, count - 1));
    host.render();
    return true;
  }
  if (ev.key === "ArrowUp") {
    ev.preventDefault();
    host.state.paletteActiveIndex = Math.max(0, host.state.paletteActiveIndex - 1);
    host.render();
    return true;
  }
  if (ev.key === "Enter") {
    ev.preventDefault();
    activatePaletteSelection(host);
    return true;
  }
  return true;
}
