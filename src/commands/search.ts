import { searchTasks, taskSummaries } from "../core/store";
import type { TaskData } from "../core/task";
import { isClosedStatus } from "../core/status";

// AIQA-0132: `aiqa search` excludes done/archived by default (searchTasks does the hiding; see
// store.ts). `--all` opts back into the old full listing; when closed tasks ARE included, open
// matches rank BEFORE closed ones (stable within each group, preserving the priority order
// searchTasks already applied) so closed noise never buries actionable hits.
export function runSearch(term: string, json: boolean, opts: { project?: string; includeClosed?: boolean } = {}): void {
  const results = searchTasks(term, { project: opts.project, includeClosed: opts.includeClosed });
  // Rank on BOTH output paths (Muse P1): --json is the agent-consumed format, so an unranked
  // interleave would put closed noise above actionable hits exactly where it hurts most.
  const ranked = rankOpenFirst(results);
  if (json) { console.log(JSON.stringify(ranked)); return; }
  // searchTasks returns TaskData (no title); reuse taskSummaries' title-parsing (mapped by id) so
  // search's human output carries the same title `list`'s human output shows. taskSummaries() is
  // called ONCE and looked up by id from a Map, rather than once per hit (N+1). Filtered to the
  // same closed-visibility as the hits (Muse P3): with closed hidden, closed titles are unneeded.
  const summaryById = new Map(
    taskSummaries({ project: opts.project, excludeClosed: !opts.includeClosed }).map((s) => [s.id, s.title])
  );
  // Human line reuses `list`'s exact format (id [status] project risk title).
  for (const t of ranked) console.log(`${t.id} [${t.status}] ${t.project} ${t.risk} ${summaryById.get(t.id) ?? ""}`);
}

// Stable partition: open tasks first, closed (done/archived) after — only observable when closed
// tasks were included via the opt-in.
export function rankOpenFirst(results: TaskData[]): TaskData[] {
  return [
    ...results.filter((t) => !isClosedStatus(t.status)),
    ...results.filter((t) => isClosedStatus(t.status)),
  ];
}
