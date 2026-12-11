import type { TaskData } from "./task";

export function applyReorder(tasks: TaskData[], fromIndex: number, toIndex: number): TaskData[] {
  if (fromIndex === toIndex || fromIndex < 0 || fromIndex >= tasks.length) return tasks.slice();
  const clampedTo = Math.max(0, Math.min(toIndex, tasks.length - 1));
  const result = tasks.slice();
  const [moved] = result.splice(fromIndex, 1);
  result.splice(clampedTo, 0, moved);
  return result;
}

export function renumberByOrder(tasks: TaskData[], step = 10): TaskData[] {
  return tasks.map((task, index) => ({ ...task, priority: (index + 1) * step }));
}

export function validateApplyOrder(candidates: TaskData[], requestedIds: string[]): void {
  if (requestedIds.length === 0) {
    throw new Error("--apply requires at least one task id");
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const id of requestedIds) {
    if (seen.has(id)) duplicates.add(id);
    seen.add(id);
  }
  if (duplicates.size > 0) {
    throw new Error(`--apply list has duplicate task ids: ${[...duplicates].join(", ")}`);
  }

  const candidateIds = new Set(candidates.map((t) => t.id));
  const extra = requestedIds.filter((id) => !candidateIds.has(id));
  if (extra.length > 0) {
    throw new Error(`--apply list has ids outside the current scope: ${extra.join(", ")}`);
  }

  const requestedSet = new Set(requestedIds);
  const missing = candidates.map((t) => t.id).filter((id) => !requestedSet.has(id));
  if (missing.length > 0) {
    throw new Error(`--apply list is missing task ids currently in scope: ${missing.join(", ")}`);
  }
}
