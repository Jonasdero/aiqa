import { taskSummaries, countPapercuts, type TaskSummary } from "../core/store";
import { comparePriority } from "../core/task";
import { STATUSES, isClosedStatus } from "../core/status";
import { shouldNudgeOnPapercuts } from "../core/papercut";

function groupByStatus(items: TaskSummary[]): Map<string, TaskSummary[]> {
  const grouped = new Map<string, TaskSummary[]>();
  for (const t of items) {
    const bucket = grouped.get(t.status) ?? [];
    bucket.push(t);
    grouped.set(t.status, bucket);
  }
  return grouped;
}

// A one-line, easy-to-ignore nudge — not a warning block, not blocking output — appended to the
// text board only once open papercuts pile up past the shared threshold, so friction that's
// already being captured actually surfaces here instead of only via a manual
// `aiqa papercut digest` pull. Filtered by the same --project the board itself is filtered by.
export function papercutNudgeLine(filters: { project?: string } = {}): string | null {
  const openCount = countPapercuts({ status: "open", project: filters.project });
  if (!shouldNudgeOnPapercuts(openCount)) return null;
  return `${openCount} open papercuts (run: aiqa papercut digest)`;
}

export function boardView(filters: { project?: string; all?: boolean } = {}): TaskSummary[] {
  // AIQA-0132: the CLI board hides closed (done/archived) tasks by default; `--all` restores the
  // old full listing. The serve web UI uses its own store reads and is untouched by this.
  const all = filters.all === true;
  const items = all
    ? taskSummaries({ project: filters.project })
    : taskSummaries({ project: filters.project, excludeClosed: true });
  return items;
}

export function renderBoard(filters: { project?: string; all?: boolean } = {}): string {
  const items = boardView(filters);
  const nudge = papercutNudgeLine(filters);
  if (items.length === 0) {
    let empty = "No tasks yet. Run `aiqa new` to create one.";
    if (filters.all !== true) {
      // Distinguish "nothing exists" from "only closed work exists" (Muse P2): claiming there are
      // no tasks when 10 done ones are merely hidden invites duplicate re-filing — the exact
      // behavior AIQA-0133 fights. Costs one extra store read, only on an already-empty board.
      const closed = taskSummaries({ project: filters.project }).filter((t) => isClosedStatus(t.status)).length;
      if (closed > 0) empty = `No open tasks (${closed} done/archived hidden; run with --all).`;
    }
    return nudge ? `${empty}\n\n${nudge}` : empty;
  }
  const grouped = groupByStatus(items);
  const output: string[] = [];
  for (const status of STATUSES) {
    const bucket = grouped.get(status);
    if (!bucket || bucket.length === 0) continue;
    output.push(status.toUpperCase());
    const ordered = bucket.slice().sort(comparePriority);
    for (const t of ordered) {
      const suffix = t.blocked ? " [BLOCKED]" : "";
      output.push(`  ${t.id} ${t.project} ${t.risk} ${t.title}${suffix}`);
    }
  }
  if (nudge) output.push("", nudge);
  return output.join("\n");
}

export type BoardColumn = { status: string; tasks: TaskSummary[] };

// JSON board view: every status is a column (even empty), so a scripted consumer never has to
// special-case a missing column the way the text view's skip-if-empty rendering does.
export function boardColumns(filters: { project?: string; all?: boolean } = {}): BoardColumn[] {
  const grouped = groupByStatus(boardView(filters));
  return STATUSES.map((status) => ({
    status,
    tasks: (grouped.get(status) ?? []).slice().sort(comparePriority),
  }));
}
