import { localHumanContext, requireScope, requireZone, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { withMutationLock } from "../core/lock";
import {
  addTaskLink,
  listTaskLinks,
  removeTaskLink,
  type AddTaskLinkInput,
  type TaskLink,
  type TaskLinkIdentity,
} from "../core/task-links";
import { taskZoneOrNull } from "../core/store";

function requireTaskZone(ctx: RequestContext, taskId: string): void {
  const zone = taskZoneOrNull(getDb(), taskId);
  if (zone === null) throw new Error(`Task not found: ${taskId}`);
  requireZone(ctx, zone);
}

export function runTaskLinkAdd(
  taskId: string,
  input: AddTaskLinkInput,
  ctx: RequestContext = localHumanContext()
): TaskLink {
  requireScope(ctx, "task:update");
  requireTaskZone(ctx, taskId);
  return withMutationLock(() => addTaskLink(getDb(), taskId, input, ctx));
}

export function runTaskLinkList(taskId: string, ctx: RequestContext = localHumanContext()): TaskLink[] {
  requireScope(ctx, "task:read");
  requireTaskZone(ctx, taskId);
  return listTaskLinks(getDb(), taskId);
}

export function runTaskLinkRemove(
  taskId: string,
  identity: TaskLinkIdentity,
  ctx: RequestContext = localHumanContext()
): TaskLink {
  requireScope(ctx, "task:update");
  requireTaskZone(ctx, taskId);
  return withMutationLock(() => removeTaskLink(getDb(), taskId, identity, ctx));
}
