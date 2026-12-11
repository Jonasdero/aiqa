import { computeStats, computeCycleTimeStats } from "../core/store";

// Human-readable duration formatting for the --cycle-time report. Keeps it coarse (biggest two
// units) rather than a full breakdown down to seconds — cycle-time reporting is about spotting
// where a task/project is bottlenecked, not sub-second precision.
function formatDuration(ms: number): string {
  if (ms <= 0) return "0m";
  const minutes = Math.floor(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const mins = minutes % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

function runCycleTime(opts: { project?: string; json?: boolean }): void {
  const s = computeCycleTimeStats({ project: opts.project });
  if (opts.json) { console.log(JSON.stringify(s)); return; }
  console.log("Cycle time by project/status:");
  for (const [project, byStatus] of s.byProjectStatus) {
    console.log(`  ${project}:`);
    for (const [status, ms] of byStatus) console.log(`    ${status}: ${formatDuration(ms)}`);
  }
  console.log("Overall time-in-status:");
  for (const [status, ms] of s.overallByStatus) console.log(`  ${status}: ${formatDuration(ms)}`);
  console.log("Per task:");
  for (const t of s.perTask) {
    console.log(`  ${t.id} (${t.project}, currently ${t.status}) — total ${formatDuration(t.totalMs)}`);
    for (const [status, ms] of t.byStatus) console.log(`    ${status}: ${formatDuration(ms)}`);
  }
}

export function runStats(opts: { project?: string; json?: boolean; cycleTime?: boolean } = {}): void {
  if (opts.cycleTime) { runCycleTime(opts); return; }
  const s = computeStats({ project: opts.project });
  if (opts.json) { console.log(JSON.stringify(s)); return; }
  console.log(`Total tasks: ${s.total}`);
  console.log(`Regressions: ${s.regressions}`);
  console.log("By status:");
  for (const [status, c] of s.byStatus) console.log(`  ${status}: ${c}`);
  console.log("By project:");
  for (const [project, c] of s.byProject) console.log(`  ${project}: ${c}`);
  // AIQA-0137 health counters (appended; all pre-existing lines above unchanged).
  console.log(`Open: ${s.openCount}`);
  console.log(`Stale open (created more than ${s.staleOpenThresholdDays} days ago): ${s.staleOpenCount}`);
  console.log(`Closed in last 14 days: ${s.closedLast14Days}`);
}
