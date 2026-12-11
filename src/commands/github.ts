import { localHumanContext, requireScope, type RequestContext } from "../core/context";
import { createGhClient, defaultGhRunner, type GhRunner } from "../core/gh";
import { deleteGithubBase, runGithubSync, type SyncReport } from "../core/github-sync";
import { withFileLock, withMutationLock } from "../core/lock";
import { githubSyncLockPath, SYNC_BUSY } from "../core/paths";
import { loadProjectProfile, loadTask, updateTask } from "../core/store";
import { nowIso } from "../core/task";

export type GithubDeps = { runner: GhRunner; sleep: (ms: number) => void; now: () => string };
const defaultDeps = (): GithubDeps => ({ runner: defaultGhRunner, sleep: (ms) => Bun.sleepSync(ms), now: nowIso });

export function runGithubSyncCommand(
  opts: { project: string; dryRun?: boolean },
  deps: GithubDeps = defaultDeps(),
  ctx: RequestContext = localHumanContext()
): SyncReport {
  // Authorization and opt-in come before any gh call.
  for (const scope of ["task:create", "task:update", "task:transition"] as const) requireScope(ctx, scope);
  const gh = createGhClient(deps.runner, { sleep: deps.sleep });
  // The profile is read after the lock is held, so a switch or opt-out that finished earlier is seen.
  return withFileLock(githubSyncLockPath(), () => {
    const profile = loadProjectProfile(opts.project);
    if (!profile?.githubRepo) {
      throw new Error(`${opts.project} is not connected to GitHub. Run \`aiqa project set ${opts.project} --github owner/repo\`.`);
    }
    return runGithubSync(profile, gh, { dryRun: opts.dryRun, now: deps.now, ctx });
  }, "the github sync lock");
}

// For a deleted or transferred issue: forget the link so the next sync creates a fresh issue.
// Takes the sync lock first (same order as the sync), so it never races a running sync's writes.
export function runGithubUnlink(id: string, ctx: RequestContext = localHumanContext()): string {
  requireScope(ctx, "task:update");
  return withFileLock(githubSyncLockPath(), () => withMutationLock(() => {
    const { data, body } = loadTask(id);
    if (!data.github_issue) throw new Error(`${id} is not linked to a GitHub issue`);
    updateTask(id, { ...data, github_issue: "" }, body, "github.unlink", { issue: data.github_issue });
    deleteGithubBase(data.id);
    return data.github_issue;
  }), "the github sync lock", SYNC_BUSY);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

export function formatGithubSyncReport(r: SyncReport): string {
  const out = [r.dryRun ? `dry run: ${r.header}` : r.header];
  const line = (label: string, parts: Array<[number, string]>) => {
    const text = parts.filter(([n]) => n > 0).map(([, t]) => t).join(", ");
    if (text) out.push(`${label.padEnd(10)}${text}`);
  };
  if (r.dryRun) {
    for (const p of r.planned) out.push(p);
    if (!r.planned.length) out.push("nothing to sync");
  } else {
    line("push", [[r.push.created, plural(r.push.created, "issue") + " created"], [r.push.updated, `${r.push.updated} updated`],
      [r.push.labels, plural(r.push.labels, "label change")], [r.push.closed, `${r.push.closed} closed`], [r.push.comments, plural(r.push.comments, "comment")]]);
    line("pull", [[r.pull.created, plural(r.pull.created, "task") + " created"], [r.pull.moved, `${r.pull.moved} moved`],
      [r.pull.updated, `${r.pull.updated} updated`], [r.pull.comments, plural(r.pull.comments, "comment")]]);
  }
  for (const s of r.skipped) out.push(`${"skipped".padEnd(10)}${s}`);
  for (const c of r.conflicts) out.push(`${"conflict".padEnd(10)}${c}`);
  if (r.deferred) out.push(`${"deferred".padEnd(10)}${plural(r.deferred, "issue")} (limit 50 per run). Run sync again.`);
  if (r.heldBy.length) out.push(`${"cursor".padEnd(10)}held by ${r.heldBy.map((n) => `#${n}`).join(", ")} (fix them, then re-run)`);
  for (const e of r.errors) out.push(`${"error".padEnd(10)}${e}`);
  if (!r.dryRun && out.length === 1) out.push("nothing to sync");
  return out.join("\n");
}
