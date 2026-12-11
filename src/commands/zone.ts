import { isValidZone, localHumanContext, requireZone, ZONES, type RequestContext } from "../core/context";
import { assertSingleLine } from "../core/frontmatter";
import { getDb } from "../core/db";
import { withMutationLock } from "../core/lock";
import { setTaskZone, taskZoneOrNull } from "../core/store";

export interface ZoneSetResult {
  taskId: string;
  fromZone: string;
  toZone: string;
  version: number;
}

// `aiqa zone set <id> --zone <slug>`: moves a task's placement zone (tasks.zone), Phase 10's first
// writable zone path. `ctx` defaults to localHumanContext() -- the same default runMove/next.ts's
// nextForRole use -- so bare CLI usage (a single trusted local operator, wildcard-granted) keeps
// working unmodified; an HTTP caller would pass its own authenticated ctx instead.
//
// requireZone is checked on BOTH the task's CURRENT zone and the TARGET zone, not just the target.
// Checking only the target would let a principal granted nothing but "team-a" yank a task sitting in
// "finance" straight into "team-a" it never had "finance" entitlement to touch in the first place --
// the move OUT of a zone is just as much an authorization decision as the move IN to one, so both
// ends of the move are gated.
export function runZoneSet(
  id: string,
  flags: Record<string, string | boolean>,
  ctx: RequestContext = localHumanContext()
): ZoneSetResult {
  if (!id || !id.trim()) throw new Error("Task id is required");

  const toZone = flags.zone;
  if (typeof toZone !== "string" || !toZone.trim()) throw new Error("--zone is required");
  assertSingleLine(toZone, "--zone");
  if (!isValidZone(toZone)) throw new Error(`--zone must be one of: ${ZONES.join(", ")}, or a zone already in use`);

  return withMutationLock(() => {
    const db = getDb();
    try {
      const fromZone = taskZoneOrNull(db, id);
      if (fromZone === null) throw new Error(`Task not found: ${id}`);
      requireZone(ctx, fromZone);
      requireZone(ctx, toZone);
      // setTaskZone (src/core/store.ts) is the dedicated raw-UPDATE write path -- not routed
      // through updateTask/TaskData, since zone is deliberately not a TaskData field (see that
      // file's comments on renderTaskMarkdown/taskParams for why).
      const version = setTaskZone(db, id, toZone, ctx);
      return { taskId: id, fromZone, toZone, version };
    } finally {
      db.close();
    }
  });
}

export function formatZoneSetResult(result: ZoneSetResult): string {
  return `${result.taskId} zone: ${result.fromZone} -> ${result.toZone} (version ${result.version})`;
}
