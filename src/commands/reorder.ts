import readline from "node:readline";
import { applyReorder, renumberByOrder, validateApplyOrder } from "../core/reorder";
import { withMutationLock } from "../core/lock";
import { queryTasks, reorderTasks } from "../core/store";
import type { TaskData } from "../core/task";

type ReorderStream = NodeJS.ReadStream & { isTTY?: boolean; setRawMode?: (mode: boolean) => void };

export function loadReorderCandidates(filters: { status?: string; project?: string } = {}): TaskData[] {
  return queryTasks(filters);
}
export function persistReorder(tasks: TaskData[]): void {
  reorderTasks(tasks);
}

function renderList(tasks: TaskData[], selected: number): string {
  return tasks.map((t, i) => `${i === selected ? ">" : " "} ${t.id} [${t.status}] ${t.project} priority ${t.priority}`).join("\n");
}

export function runReorderInteractive(
  filters: { status?: string; project?: string } = {},
  input: ReorderStream = process.stdin,
  output: NodeJS.WriteStream = process.stdout
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!input.isTTY) {
      throw new Error("aiqa reorder requires an interactive terminal; use --apply <id,id,...> for non-interactive/scripted use");
    }
    let tasks = loadReorderCandidates(filters);
    if (tasks.length === 0) { output.write("No tasks to reorder.\n"); resolve(); return; }
    let selected = 0;
    const draw = () => {
      output.write("\x1Bc");
      output.write("aiqa reorder — up/down to move, enter to save, q to quit without saving\n\n");
      output.write(renderList(tasks, selected) + "\n");
    };
    const wasRaw = input.isTTY === true;
    if (wasRaw) input.setRawMode?.(true);
    readline.emitKeypressEvents(input);
    input.resume();
    const cleanup = () => { input.removeListener("keypress", onKeypress); if (wasRaw) input.setRawMode?.(false); input.pause(); };
    function onKeypress(_str: string, key: { name?: string; ctrl?: boolean }) {
      if (key.name === "up") { const to = Math.max(0, selected - 1); tasks = applyReorder(tasks, selected, to); selected = to; draw(); }
      else if (key.name === "down") { const to = Math.min(tasks.length - 1, selected + 1); tasks = applyReorder(tasks, selected, to); selected = to; draw(); }
      else if (key.name === "return") { cleanup(); try { withMutationLock(() => persistReorder(renumberByOrder(tasks))); output.write("Saved new priority order.\n"); resolve(); } catch (err) { reject(err); } }
      else if (key.name === "q" || (key.ctrl && key.name === "c")) { cleanup(); output.write("Quit without saving.\n"); resolve(); }
    }
    input.on("keypress", onKeypress);
    draw();
  });
}

export function runReorderApply(requestedIds: string[], filters: { status?: string; project?: string } = {}): void {
  withMutationLock(() => {
    const candidates = loadReorderCandidates(filters);
    validateApplyOrder(candidates, requestedIds);
    const byId = new Map(candidates.map((t) => [t.id, t]));
    const ordered = requestedIds.map((id) => byId.get(id)!);
    persistReorder(renumberByOrder(ordered));
  });
}
