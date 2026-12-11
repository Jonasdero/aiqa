import { getDb } from "../core/db";
import { closedTasksWithClosures, findSimilarAmong, loadTask, projectStopwords, type MatchCandidate } from "../core/store";
import { titleOf } from "../core/task";
import { parseSince } from "./recent";

// AIQA-0138: local, read-only, fully offline measurement report over the events table. Three
// views:
//  1. default: dup_review activity over a window — intakes, warnings per 100 intakes, disposition
//     rates by category, and --no-dup-check usage share (see also the "Duplicate metrics" section
//     in README.md for the weekly sampling procedure this report feeds);
//  2. --escape-rate: closed-work re-file detection — every task created in the window is scored
//     (v2 matcher, closed-inclusive corpus) against tasks closed in the PREVIOUS 14 days, and
//     candidate re-file pairs are printed. Pairs are CANDIDATES, not verdicts: only a human
//     (or the weekly sample review) confirms a re-file. "Newest wins": when several new tasks
//     match the same closed task, only the newest pairing is reported.

type EventRow = { at: string; command: string; task_id: string | null; detail: string };

function eventsSince(sinceIso: string): EventRow[] {
  const db = getDb();
  try {
    return db
      .query("SELECT at, command, task_id, detail FROM events WHERE at >= $since AND command IN ('new','dup_review') ORDER BY at")
      .all({ $since: sinceIso }) as EventRow[];
  } finally {
    db.close();
  }
}

function parseDetail(row: EventRow): Record<string, unknown> {
  try { return JSON.parse(row.detail) as Record<string, unknown>; } catch { return {}; }
}

export type DupReport = {
  window: { from: string; to: string };
  intakes: number;
  dupReviewEvents: number;
  warningsPer100Intakes: number;
  dispositions: { reuse_existing: number; create_related: number; create_new: number; dismiss: number };
  dispositionRates: Record<string, number>;
  // Reuse decisions recorded without creating anything (Oracle F4): real decisions, but they are
  // not intakes — reported separately instead of inflating the warning rate.
  reuseDecisions: number;
  refusals: number;
  noDupCheck: { count: number; shareOfIntakes: number };
};

export function runDupReport(opts: { weeks?: number; project?: string; json?: boolean; escapeRate?: boolean; since?: string } = {}): void {
  const now = new Date();
  // Muse P3-8: --since wins over --weeks; --weeks must be positive so a 0/negative window cannot
  // silently produce an empty "everything is fine" report.
  if (opts.since === undefined && opts.weeks !== undefined && (!Number.isFinite(opts.weeks) || opts.weeks <= 0)) {
    throw new Error("--weeks must be a positive number (or use --since <Nd|h>)");
  }
  const windowMs = opts.since ? parseSince(opts.since) : (opts.weeks ?? 4) * 7 * 24 * 60 * 60 * 1000;
  const from = new Date(now.getTime() - windowMs).toISOString();

  if (opts.escapeRate) {
    runEscapeRate({ from, project: opts.project, json: opts.json });
    return;
  }

  const events = eventsSince(from).filter((e) => {
    if (!e.task_id) return false;
    if (!opts.project) return true;
    return projectOf(e) === opts.project;
  });
  const intakes = events.filter((e) => e.command === "new").length;
  const reviewEvents = events.filter((e) => e.command === "dup_review");
  // Oracle F4 (round-1 v4 cluster): a "warning shown" must be an ACTUAL warned intake, not just
  // any non-no-dup-check dup_review event. Concretely: (a) a review-mode intake in an empty
  // project records an event with zero candidates — no warning was shown; (b) --dup-reuse
  // decisions record events against the REUSED task without creating anything — they are real
  // decisions but not intakes, and letting them into the numerator inflated the rate past 100
  // per 100 intakes. A warned intake therefore is: candidates were presented (the warning block
  // ran) AND the intake created something (every non-reuse disposition creates).
  const warnedIntakes = reviewEvents.filter((e) => {
    const detail = parseDetail(e);
    const candidates = detail.candidates;
    return Array.isArray(candidates) && candidates.length > 0 && detail.disposition !== "reuse_existing" && detail.disposition !== "refused";
  });
  // Gate refusals (disposition "refused") create nothing; they are counted apart so gate fires vs
  // overrides stay visible.
  const refusals = reviewEvents.filter((e) => parseDetail(e).disposition === "refused").length;
  const reuseOnlyDecisions = reviewEvents.filter((e) => parseDetail(e).disposition === "reuse_existing").length;
  const dispositions = { reuse_existing: 0, create_related: 0, create_new: 0, dismiss: 0 };
  for (const e of reviewEvents) {
    const d = parseDetail(e).disposition;
    if (typeof d === "string" && d in dispositions) dispositions[d as keyof typeof dispositions]++;
  }
  // README contract: disposition RATES are shares of WARNED INTAKES (the decided population).
  // Raw `dispositions` counts stay over all dup_review events (reuse decisions included).
  // Note (muse round-2): reuse_existing is structurally 0% here BY DESIGN — a reuse decision
  // never creates anything, so it is never a warned intake; reuse volume lives in reuseDecisions.
  const dispositionCountsAmongWarned = { reuse_existing: 0, create_related: 0, create_new: 0, dismiss: 0 };
  for (const e of warnedIntakes) {
    const d = parseDetail(e).disposition;
    if (typeof d === "string" && d in dispositionCountsAmongWarned) dispositionCountsAmongWarned[d as keyof typeof dispositionCountsAmongWarned]++;
  }
  const totalDispositions = warnedIntakes.length;
  const dispositionRates: Record<string, number> = {};
  for (const [k, v] of Object.entries(dispositionCountsAmongWarned)) {
    dispositionRates[k] = totalDispositions > 0 ? Math.round((1000 * v) / totalDispositions) / 10 : 0;
  }
  const noDupCheckCount = reviewEvents.filter((e) => parseDetail(e).mode === "no_dup_check").length;
  const report: DupReport = {
    window: { from, to: now.toISOString() },
    intakes,
    dupReviewEvents: reviewEvents.length,
    warningsPer100Intakes: intakes > 0 ? Math.round((1000 * warnedIntakes.length) / intakes) / 10 : 0,
    dispositions,
    dispositionRates,
    reuseDecisions: reuseOnlyDecisions,
    refusals,
    noDupCheck: { count: noDupCheckCount, shareOfIntakes: intakes > 0 ? Math.round((1000 * noDupCheckCount) / intakes) / 10 : 0 },
  };
  if (opts.json) { console.log(JSON.stringify(report)); return; }
  console.log(`Duplicate metrics ${report.window.from} .. ${report.window.to}${opts.project ? ` (project ${opts.project})` : ""}:`);
  console.log(`  Intakes: ${report.intakes}`);
  console.log(`  Warnings per 100 intakes: ${report.warningsPer100Intakes}`);
  console.log(`  Dispositions (of ${totalDispositions} warned intakes; raw counts over ${report.dupReviewEvents} dup_review events):`);
  for (const [k, v] of Object.entries(report.dispositions)) {
    console.log(`    ${k}: ${v} (${report.dispositionRates[k]}% of warned intakes)`);
  }
  console.log(`  Reuse-only decisions (no new ticket filed): ${report.reuseDecisions}`);
  console.log(`  Gate refusals (nothing created): ${report.refusals}`);
  console.log(`  --no-dup-check usage: ${report.noDupCheck.count} (${report.noDupCheck.shareOfIntakes}% of intakes)`);
}

function projectOf(e: EventRow): string {
  const p = parseDetail(e).project;
  return typeof p === "string" ? p : "";
}

// --escape-rate: candidate re-file pairs between a window's new tickets and the tasks closed in the
// 14 days BEFORE each new ticket's creation. Fully offline: the v2 matcher runs over the closed
// corpus in-process; no network, no writes. Printed pairs are candidates for human confirmation —
// by default nothing is asserted to BE a re-file.
const ESCAPE_MIN_SCORE = 25;
export type EscapePair = { newTaskId: string; newTaskTitle: string; closedTaskId: string; closedTaskTitle: string; score: number; sharedWords: string[] };

function runEscapeRate(opts: { from: string; project?: string; json?: boolean }): void {
  const creations = eventsSince(opts.from).filter((e) => e.command === "new" && e.task_id)
    .map((e) => ({ id: e.task_id as string, at: e.at, project: projectOf(e) }))
    .filter((c) => !opts.project || c.project === opts.project)
    // Newest first: "newest wins" — when several new tasks pair with the same closed task, only
    // the newest pairing is reported.
    .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));

  const pairs: EscapePair[] = [];
  const claimedClosed = new Set<string>();
  for (const creation of creations) {
    let newTask: { data: { title?: string; project: string; created_at: string }; body: string };
    try {
      const loaded = loadTask(creation.id);
      newTask = { data: { title: undefined, project: loaded.data.project, created_at: loaded.data.created_at }, body: loaded.body };
    } catch {
      continue; // deleted since creation
    }
    const windowStart = new Date(new Date(newTask.data.created_at).getTime() - 14 * 24 * 60 * 60 * 1000).toISOString();
    // Escape-rate corpus matches TITLE-ONLY (description ""), because the closed-candidate list is
    // built from closedTasksWithClosures (titles, no bodies). Title-only keeps the escape signal
    // high-precision; the pairs are candidates for human confirmation anyway.
    const closedCorpus: MatchCandidate[] = closedTasksWithClosures({ project: newTask.data.project })
      .filter((t) => t.closedAt !== null && t.closedAt >= windowStart && t.closedAt <= newTask.data.created_at && !claimedClosed.has(t.id))
      .map((t) => ({ id: t.id, title: t.title, description: "", status: t.status }));
    if (closedCorpus.length === 0) continue;
    const matches = findSimilarAmong(titleFromBody(newTask.body), "", closedCorpus, {
      excludeId: creation.id,
      limit: 3,
      // Muse P2-4: same project-token stopwords as the intake matcher, so a project named like a
      // real word ("snapshot") does not inflate escape scores here while being ignored at intake.
      extraStopwords: projectStopwords(newTask.data.project),
    }).filter((m) => m.score >= ESCAPE_MIN_SCORE && m.sharedWords.length >= 2);
    for (const m of matches) {
      claimedClosed.add(m.id);
      pairs.push({
        newTaskId: creation.id,
        newTaskTitle: titleFromBody(newTask.body),
        closedTaskId: m.id,
        closedTaskTitle: m.title,
        score: m.score,
        sharedWords: m.sharedWords,
      });
      break; // one strongest pair per new task
    }
  }

  if (opts.json) { console.log(JSON.stringify({ candidates: pairs, note: "candidate re-file pairs, not verdicts" })); return; }
  console.log("Closed-work escape candidates (candidate pairs, NOT verdicts — confirm manually):");
  if (pairs.length === 0) console.log("  none");
  for (const p of pairs) {
    console.log(`  ${p.newTaskId} "${p.newTaskTitle}" <-> ${p.closedTaskId} [closed] "${p.closedTaskTitle}" (score ${p.score}; shared: ${p.sharedWords.join(", ")})`);
  }
}

function titleFromBody(body: string): string {
  return titleOf(body);
}
