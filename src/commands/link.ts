import type { RequestContext } from "../core/context";
import { withMutationLock } from "../core/lock";
import { addRelated, setParent, clearParent, taskExists, requireTaskId } from "../core/store";

export type LinkOptions = { parentId: string } | { detach: true } | { relatedId: string };

// Links (or unlinks) childId's parent, or (FEAT-08 / QA-0060) records a non-hierarchical
// "related-to" link between two tasks. Mirrors the reorder.ts convention: the mutation itself is
// wrapped in withMutationLock here, while the git audit commit (commitOrWarn) is the caller's
// responsibility in cli.ts — matching every other mutating command in that file.
//
// Every id here is resolved through requireTaskId() up front (before the taskExists checks and
// before it's handed to a store write): none of these ids route through loadTask/updateTask, the
// store's own alias choke points, so this is one of the "handful of commands that take a task id
// positionally" the alias layer names explicitly.
export function runLink(rawChildId: string, opts: LinkOptions, ctx?: RequestContext): void {
  if (!rawChildId || !rawChildId.trim()) throw new Error("A child task id is required");
  const childId = requireTaskId(rawChildId);
  if (!taskExists(childId)) throw new Error(`Task not found: ${rawChildId}`);

  if ("detach" in opts) {
    withMutationLock(() => clearParent(childId, ctx));
    return;
  }

  if ("relatedId" in opts) {
    const { relatedId: rawRelatedId } = opts;
    if (!rawRelatedId || !rawRelatedId.trim()) throw new Error("--related requires a task id value");
    const relatedId = requireTaskId(rawRelatedId);
    if (!taskExists(relatedId)) throw new Error(`Task not found: ${rawRelatedId}`);
    withMutationLock(() => addRelated(childId, relatedId));
    return;
  }

  const { parentId: rawParentId } = opts;
  if (!rawParentId || !rawParentId.trim()) throw new Error("--parent requires a task id value");
  const parentId = requireTaskId(rawParentId);
  withMutationLock(() => setParent(childId, parentId, ctx));
}
