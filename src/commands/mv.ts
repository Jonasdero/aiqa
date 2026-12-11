import { localHumanContext, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { appendUnderHeading, assertSingleLine } from "../core/frontmatter";
import { activeLeaseFor, assertLeaseOwner } from "../core/leases";
import { withMutationLock } from "../core/lock";
import { loadTask, queryChildren, updateTask } from "../core/store";
import { nowIso, type TaskData } from "../core/task";

export const MV_USAGE = "aiqa mv <id> [<id>...] --project <name> [--lease-token <t>] [--yes]";

export interface RunMvOptions {
  ctx?: RequestContext;
  leaseToken?: string;
  /** Validate and return the plan; change nothing. */
  dryRun?: boolean;
}

// Moves tasks to another project: only `project` changes. The id, status, parent link and history
// stay; a "moved from X to Y" History line is appended. The target project needs no setup (same as
// `aiqa new`), and its profile is not copied. All tasks are validated before the first write, so a
// bad id or a blocked task moves nothing. The writes then go one by one through updateTask (CAS,
// event log, projection), so a concurrent edit on a later id can still leave earlier ids moved.
export function runMv(rawIds: string[], rawProject: string, opts: RunMvOptions = {}): { id: string; from: string }[] {
  const project = rawProject.trim();
  if (!project) throw new Error("--project is required");
  assertSingleLine(project, "--project");
  if (rawIds.length === 0) throw new Error(`Usage: ${MV_USAGE}`);
  const ctx = opts.ctx ?? localHumanContext();

  return withMutationLock(() => {
    const tasks = new Map<string, { data: TaskData; body: string }>();
    for (const raw of rawIds) {
      const task = loadTask(raw);
      tasks.set(task.data.id, task);
    }
    const db = getDb();
    for (const { data } of tasks.values()) {
      if (data.project === project) throw new Error(`${data.id} is already in project ${project}`);
      const lease = activeLeaseFor(db, data.id);
      if (lease) {
        let owned = false;
        if (opts.leaseToken) {
          try {
            assertLeaseOwner(db, lease, ctx, opts.leaseToken);
            owned = true;
          } catch {
            // not the owner: fall through to the refusal below
          }
        }
        if (!owned) {
          throw new Error(
            `${data.id} is leased until ${lease.expiresAt}; pass the lease token (--lease-token or AIQA_LEASE_TOKEN), release the lease (aiqa lease release ${lease.id}), or wait for it to expire`
          );
        }
      }
      // A move must not split an epic from its children: every parent and child ends up in the
      // target project, either already there or listed in this same call.
      const together = (other: TaskData) => tasks.has(other.id) || other.project === project;
      if (data.parent_id) {
        const parent = loadTask(data.parent_id).data;
        if (!together(parent)) {
          throw new Error(`${data.id} has parent ${parent.id} in project ${parent.project}; list the whole epic and its children in one call`);
        }
      }
      for (const child of queryChildren(data.id)) {
        if (!together(child)) {
          throw new Error(`${data.id} has child ${child.id} in project ${child.project}; list the whole epic and its children in one call`);
        }
      }
    }

    const plan = [...tasks.values()].map(({ data }) => ({ id: data.id, from: data.project }));
    if (opts.dryRun) return plan;
    for (const { data, body } of tasks.values()) {
      const from = data.project;
      const updatedBody = appendUnderHeading(body, "## History", `- ${nowIso()}: moved from ${from} to ${project}`);
      updateTask(data.id, { ...data, project }, updatedBody, "mv", { from_project: from, to_project: project }, { ctx });
    }
    return plan;
  });
}
