import { withMutationLock } from "../core/lock";
import { addDependency, removeDependency, taskExists, requireTaskId } from "../core/store";

// Mirrors link.ts's convention: the mutation is wrapped in withMutationLock here, while the git
// audit commit (commitOrWarn) is the caller's responsibility in cli.ts, matching every other
// mutating command in that file. taskExists checks here give a clear "task not found" error before
// store.ts's own transactional checks (self-dependency, cycle detection) run.
//
// Both ids resolved through requireTaskId() up front, same reasoning as link.ts: neither routes
// through loadTask/updateTask, so this command owns its own alias resolution.
export function runDependsAdd(rawTaskId: string, rawDependsOnId: string): void {
  if (!rawTaskId || !rawTaskId.trim()) throw new Error("A task id is required");
  if (!rawDependsOnId || !rawDependsOnId.trim()) throw new Error("--on requires a task id value");
  const taskId = requireTaskId(rawTaskId);
  const dependsOnId = requireTaskId(rawDependsOnId);
  if (!taskExists(taskId)) throw new Error(`Task not found: ${rawTaskId}`);
  if (!taskExists(dependsOnId)) throw new Error(`Task not found: ${rawDependsOnId}`);
  withMutationLock(() => addDependency(taskId, dependsOnId));
}

export function runDependsRemove(rawTaskId: string, rawDependsOnId: string): void {
  if (!rawTaskId || !rawTaskId.trim()) throw new Error("A task id is required");
  if (!rawDependsOnId || !rawDependsOnId.trim()) throw new Error("--on requires a task id value");
  const taskId = requireTaskId(rawTaskId);
  const dependsOnId = requireTaskId(rawDependsOnId);
  if (!taskExists(taskId)) throw new Error(`Task not found: ${rawTaskId}`);
  withMutationLock(() => removeDependency(taskId, dependsOnId));
}
