import { closedTasksWithClosures, type ClosedTaskInfo } from "../core/store";

// AIQA-0137: closed-work read surface. With done/archived hidden by default (AIQA-0132), agents
// re-file work that was completed days ago because the closed ticket is invisible during
// investigation. `aiqa recent --closed --since 14d` lists recently closed tasks WITHOUT injecting
// anything into other agent-facing surfaces: this is an explicit opt-in command, read-only.

// Parses --since <Nd|h> into milliseconds. Coarse units only: the closure data is wall-clock
// event timestamps, so sub-minute precision would be false comfort.
export function parseSince(value: string): number {
  const m = value.match(/^(\d+)(d|h)$/);
  if (!m) throw new Error(`--since must look like "14d" or "12h", got "${value}"`);
  const amount = Number(m[1]);
  return amount * (m[2] === "d" ? 24 * 60 * 60 * 1000 : 60 * 60 * 1000);
}

export function runRecent(opts: { closed?: boolean; since?: string; project?: string; json?: boolean } = {}): void {
  // Deliberately opt-in only: a plain `aiqa recent` with no --closed has no defined semantics yet
  // (an "everything recently touched" view competes with list/board); fail loudly instead of
  // guessing.
  if (!opts.closed) throw new Error("only --closed is supported: aiqa recent --closed --since <Nd|h>");
  if (typeof opts.since !== "string" || !opts.since.trim()) throw new Error("--since is required (e.g. --since 14d)");
  const windowMs = parseSince(opts.since.trim());
  const cutoff = new Date(Date.now() - windowMs).toISOString();
  const tasks = closedTasksWithClosures({ project: opts.project }).filter(
    (t): t is ClosedTaskInfo & { closedAt: string } => t.closedAt !== null && t.closedAt >= cutoff
  );
  // closedTasksWithClosures returns per-task closure order internally; newest-first is the read
  // contract here.
  tasks.sort((a, b) => b.closedAt.localeCompare(a.closedAt) || a.id.localeCompare(b.id));
  if (opts.json) {
    console.log(JSON.stringify({ tasks: tasks.map((t) => ({ id: t.id, title: t.title, status: t.status, closedAt: t.closedAt })) }));
    return;
  }
  if (tasks.length === 0) {
    console.log(`No tasks closed since ${cutoff}.`);
    return;
  }
  console.log(`Recently closed (since ${cutoff}):`);
  for (const t of tasks) console.log(`  ${t.id} [${t.status}] closed ${t.closedAt} — ${t.title}`);
}
