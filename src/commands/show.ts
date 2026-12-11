import {
  childProgress,
  computeScopeCheck,
  dependenciesOf,
  dependentsOf,
  isVerificationRunStale,
  taskHeadCommit,
  listAttempts,
  listVerificationRuns,
  loadTask,
  queryChildrenWithBody,
  relatedOf,
  renderTaskMarkdown,
  requireTaskId,
  type AttemptRecord,
  type DependencyStatus,
  type ScopeCheckResult,
  type VerificationRunRecord,
} from "../core/store";
import { annotateReviewCurrency, listReviews, type ReviewRecord } from "../core/reviews";
import { getDb } from "../core/db";
import type { TaskData } from "../core/task";
import { titleOf } from "../core/title";

export type LinkedTaskSummary = { id: string; title: string; status: string };

// A verification run decorated with whether it's gone stale (QA-0056) -- the commit it was
// recorded against is no longer the repo's current HEAD (any new commit, fast-forward or
// history-rewrite, moved HEAD past it), meaning code has changed since that evidence was produced.
// Computed fresh on every `show` (not stored) so it always reflects the *current* HEAD, not
// whatever HEAD was at some earlier point.
export type VerificationRunSummary = VerificationRunRecord & { stale: boolean };

export type ShowResult = {
  data: TaskData;
  body: string;
  parent?: LinkedTaskSummary;
  subtasks?: { done: number; total: number; items: LinkedTaskSummary[] };
  dependsOn?: DependencyStatus[];
  blocks?: DependencyStatus[];
  related?: LinkedTaskSummary[];
  blocked: boolean;
  verificationRuns?: VerificationRunSummary[];
  scopeCheck?: ScopeCheckResult;
  attempts?: AttemptRecord[];
  reviews?: (ReviewRecord & { current: boolean })[];
};

// Loads a task plus (when applicable) its parent link, child rollup, and depends-on/blocks
// dependency links — shared by the text and --json show output so the two can never drift on what
// "applicable" means. dependsOn/blocks are the separate task_dependencies graph (see
// core/dependencies.ts), independent of the parent/child epic hierarchy above.
function loadShowResult(rawId: string): ShowResult {
  const id = requireTaskId(rawId);
  const { data, body } = loadTask(id);
  const dependsOn = dependenciesOf(id);
  const result: ShowResult = {
    data,
    body,
    blocked: dependsOn.some((d) => d.status !== "done"),
  };
  if (dependsOn.length > 0) result.dependsOn = dependsOn;

  const blocks = dependentsOf(id);
  if (blocks.length > 0) result.blocks = blocks;

  // FEAT-08 (QA-0060): symmetric, non-hierarchical "related-to" links (see core/store.ts's
  // addRelated/relatedOf) — independent of both the parent/child hierarchy and the depends-on/blocks
  // graph above.
  const related = relatedOf(id);
  if (related.length > 0) result.related = related;

  if (data.parent_id) {
    const parent = loadTask(data.parent_id);
    result.parent = { id: parent.data.id, title: titleOf(parent.body), status: parent.data.status };
  }

  const children = queryChildrenWithBody(id);
  if (children.length > 0) {
    const { done, total } = childProgress(id);
    result.subtasks = {
      done,
      total,
      items: children.map(({ data, body: childBody }) => ({
        id: data.id,
        title: titleOf(childBody),
        status: data.status,
      })),
    };
  }

  const verificationRuns = listVerificationRuns(id);
  if (verificationRuns.length > 0) {
    // Resolve HEAD once for the whole batch instead of once per run (Task 3 perf finding).
    const resolvedHead = taskHeadCommit(data);
    result.verificationRuns = verificationRuns.map((run) => ({ ...run, stale: isVerificationRunStale(run, resolvedHead, data) }));
  }

  // QA-0058: only attach the scope check when a manifest is actually set (mirrors verificationRuns
  // above) so a task with no `aiqa scope set` call keeps an unchanged, lean `aiqa show --json` shape.
  const scopeCheck = computeScopeCheck(id);
  if (scopeCheck.manifestSet) result.scopeCheck = scopeCheck;

  // FEAT-11 (QA-0063): implementation-attempt ledger — attempts are recorded automatically by
  // updateTask (src/core/store.ts) on every in_progress entry/exit, with no dedicated command of
  // their own, so `aiqa show` is the ONLY place they surface. This is the whole point of the
  // feature: a fresh agent (or an automated pipeline) picking up a previously-attempted task can see
  // what was already tried and why it didn't stick before repeating the same broken approach.
  const attempts = listAttempts(id);
  if (attempts.length > 0) result.attempts = attempts;

  // Phase 8: review evidence, visibility before `aiqa done` -- mirrors renderAttemptsSection's
  // "this is the only place they surface" reasoning above, plus a CURRENT/STALE annotation per
  // row via annotateReviewCurrency() (core/reviews.ts), the single source of truth.
  const reviews = listReviews(getDb(), id);
  if (reviews.length > 0) {
    result.reviews = annotateReviewCurrency(getDb(), id, reviews);
  }

  return result;
}

function renderVerificationSection(result: ShowResult): string {
  if (!result.verificationRuns || result.verificationRuns.length === 0) return "";
  const lines: string[] = ["", "## Verification Runs"];
  for (const run of result.verificationRuns) {
    const commit = run.commitHash ? run.commitHash.slice(0, 12) : "(no commit)";
    const staleTag = run.stale ? " [STALE]" : "";
    lines.push(`- ${run.id}: ${run.createdAt} exit=${run.exitCode} commit=${commit}${staleTag}`);
    // QA-0056: surface staleness as a clear, impossible-to-miss warning line, not just a tag on
    // the summary row -- the commit this evidence was recorded against is no longer HEAD, so new
    // code has landed since it was produced and this pass/fail can't be assumed to still describe
    // the current state of the repo.
    if (run.stale) {
      lines.push(`  WARNING: stale evidence -- commit ${commit} is no longer HEAD; code has changed since this run.`);
    }
    lines.push(`  $ ${run.command}`);
    if (run.output) {
      for (const outLine of run.output.split("\n")) lines.push(`    ${outLine}`);
    }
  }
  return lines.join("\n");
}

// QA-0058: renders the change-scope manifest's status -- an out-of-scope-files warning takes the
// same "impossible to miss" treatment renderVerificationSection above gives stale evidence, since
// both are informational flags layered on top of the task rather than part of the Definition of
// Done gate itself.
function renderScopeSection(result: ShowResult): string {
  const check = result.scopeCheck;
  if (!check || !check.manifestSet) return "";
  const lines: string[] = ["", "## Change Scope"];
  if (!check.checked) {
    lines.push(`Scope manifest set, but not checked: ${check.reason}`);
    return lines.join("\n");
  }
  if (check.outOfScopeFiles.length > 0) {
    lines.push(
      `WARNING: ${check.outOfScopeFiles.length} changed file(s) fall outside the declared scope:`
    );
    for (const f of check.outOfScopeFiles) lines.push(`  - ${f}`);
  } else {
    lines.push(`All ${check.changedFiles.length} changed file(s) are within the declared scope.`);
  }
  return lines.join("\n");
}

// Renders oldest-first so the ledger reads as a timeline of what was tried, in order — matching
// renderVerificationSection's ordering (listVerificationRuns/listAttempts both ORDER BY seq).
function renderAttemptsSection(result: ShowResult): string {
  if (!result.attempts || result.attempts.length === 0) return "";
  const lines: string[] = ["", "## Attempts"];
  for (const attempt of result.attempts) {
    const startCommit = attempt.startCommit ? attempt.startCommit.slice(0, 12) : "(no commit)";
    const endCommit = attempt.endCommit ? attempt.endCommit.slice(0, 12) : attempt.endedAt ? "(no commit)" : "(in progress)";
    const actor = attempt.actor ?? "(unknown actor)";
    const outcome = attempt.outcome ?? "open";
    lines.push(`- ${attempt.id}: ${outcome} — ${attempt.startedAt} to ${attempt.endedAt ?? "(ongoing)"} [${actor}]`);
    lines.push(`  commit ${startCommit} -> ${endCommit}`);
    if (attempt.summary) lines.push(`  ${attempt.summary}`);
  }
  return lines.join("\n");
}

// Mirrors renderAttemptsSection's ordering precedent (listReviews is ORDER BY rowid ASC, i.e.
// oldest-first, so this reads as a timeline of review history).
function renderReviewsSection(result: ShowResult): string {
  if (!result.reviews || result.reviews.length === 0) return "";
  const lines: string[] = ["", "## Reviews"];
  for (const review of result.reviews) {
    const currency = review.current ? "CURRENT" : "STALE";
    lines.push(`- ${review.id}: ${review.verdict} by ${review.reviewerActor} at ${review.createdAt} [${currency}]`);
    if (review.findings) lines.push(`  ${review.findings}`);
  }
  return lines.join("\n");
}

function renderHierarchySection(result: ShowResult): string {
  const lines: string[] = [];

  if (result.parent) {
    lines.push("", "## Parent", `${result.parent.id}: ${result.parent.title} [${result.parent.status}]`);
  }

  if (result.subtasks) {
    const { done, total, items } = result.subtasks;
    lines.push("", `## Subtasks: ${done}/${total} done`);
    for (const item of items) {
      lines.push(`- ${item.id}: ${item.title} [${item.status}]`);
    }
  }

  if (result.dependsOn && result.dependsOn.length > 0) {
    lines.push("", "## Depends on");
    for (const dep of result.dependsOn) {
      const marker = dep.status !== "done" ? " (blocking — needs: done)" : "";
      lines.push(`- ${dep.id}: ${dep.title} [${dep.status}]${marker}`);
    }
  }

  if (result.blocks && result.blocks.length > 0) {
    lines.push("", "## Blocks");
    for (const dep of result.blocks) {
      lines.push(`- ${dep.id}: ${dep.title} [${dep.status}]`);
    }
  }

  if (result.related && result.related.length > 0) {
    lines.push("", "## Related");
    for (const rel of result.related) {
      lines.push(`- ${rel.id}: ${rel.title} [${rel.status}]`);
    }
  }

  if (result.blocked) {
    lines.push("", "BLOCKED: waiting on an unfinished dependency (see Depends on above).");
  }

  return lines.join("\n");
}

export function showTask(id: string): string {
  const result = loadShowResult(id);
  const raw = renderTaskMarkdown(result.data, result.body);
  const hierarchy = renderHierarchySection(result);
  const verification = renderVerificationSection(result);
  const scope = renderScopeSection(result);
  const attempts = renderAttemptsSection(result);
  const reviews = renderReviewsSection(result);
  const extra = `${hierarchy}${verification}${scope}${attempts}${reviews}`;
  return extra ? `${raw}${extra}\n` : raw;
}

export function showTaskJson(id: string): ShowResult {
  return loadShowResult(id);
}
