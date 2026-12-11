import type { RequestContext } from "../core/context";
import { loadTask, updateTask, queryTasks } from "../core/store";
import { withMutationLock } from "../core/lock";

export function runPriority(id: string, opts: { rank?: number; top?: boolean; bottom?: boolean }, ctx?: RequestContext): void {
  const provided = [opts.rank !== undefined, opts.top === true, opts.bottom === true].filter(Boolean).length;
  if (provided !== 1) throw new Error("Provide exactly one of: <rank>, --top, --bottom");
  withMutationLock(() => {
    const { data, body } = loadTask(id);

    let priority: number;
    if (opts.rank !== undefined) {
      if (!Number.isSafeInteger(opts.rank)) throw new Error(`Invalid priority rank: ${opts.rank}`);
      priority = opts.rank;
    } else {
      const bucket = queryTasks({ status: data.status }).filter((t) => t.id !== id);
      if (bucket.length === 0) priority = data.priority;
      else if (opts.top) priority = Math.min(...bucket.map((t) => t.priority)) - 1;
      else priority = Math.max(...bucket.map((t) => t.priority)) + 1;
    }
    updateTask(id, { ...data, priority }, body, "priority", { priority }, { ctx });
  });
}
