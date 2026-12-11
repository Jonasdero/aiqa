import type { RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { appendUnderHeading } from "../core/frontmatter";
import {
  loadTask,
  updateTask,
  doneProblems,
  isVerificationRunStale,
  listVerificationRuns,
  computeScopeCheck,
  checkRepoBinding,
  taskHeadCommit,
  formatRepoBindingWarnings,
} from "../core/store";
import { nowIso } from "../core/task";
import { withMutationLock } from "../core/lock";

export function runDone(id: string, ctx?: RequestContext): void {
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    const problems: string[] = [];
    if (data.status !== "ready_for_final_review") {
      problems.push(`status must be ready_for_final_review (currently ${data.status})`);
    }
    // doneProblems is the ONE shared Definition-of-Done gate (src/core/store.ts), also used by
    // importFromMarkdown's done-status handling, so a future gate change can't be applied here and
    // missed there (or vice versa).
    const db = getDb();
    try {
      problems.push(...doneProblems(db, data, body));
    } finally {
      db.close();
    }
    if (problems.length > 0) {
      // Hint only for the two problems an agent hits by skipping the pipeline (wrong status / no
      // recorded pass). `aiqa verify` exits 0 but is evidence, not a test result, so it never
      // satisfies either.
      const needsPipeline = problems.some((p) => p.startsWith("status must be") || p === "latest test result is not a pass");
      const hint = needsPipeline
        ? `\nHint: \`aiqa verify\` records evidence, not a test result. Sequence: ` +
          `\`aiqa move ${id} ready_for_manual_test\` -> \`aiqa pass ${id} --note "<what you checked>"\` -> ` +
          `\`aiqa move ${id} ready_for_final_review\` -> \`aiqa done ${id}\`.`
        : "";
      throw new Error(`Cannot mark ${id} done:\n- ${problems.join("\n- ")}${hint}`);
    }

    // QA-0056: warn (don't hard-block) when this task carries verification runs recorded against a
    // commit that's no longer HEAD (any new commit landing on top -- fast-forward or history
    // rewrite -- makes it stale). Chosen as a warning rather than adding it to doneProblems above:
    // verification runs (`aiqa verify`) are additional evidence layered on top of the required
    // pass/fail Definition-of-Done gate, not a required gate themselves (a task can reach
    // ready_for_final_review with zero verification runs at all), so treating a stale one as a
    // hard block would make `aiqa done` newly fail on tasks that were previously completable, purely
    // because unrelated commits landed later. `aiqa show` already renders the same staleness as a
    // clear, impossible-to-miss warning for anyone reviewing the task before marking it done; this
    // warning is the same signal surfaced at the moment of completion for anyone driving `aiqa done`
    // directly without having looked at `aiqa show` first.
    // Resolve HEAD once for the whole batch instead of once per run (Task 3 perf finding) -- but
    // only when there's actually something to check, preserving the pre-existing laziness where
    // `.filter(isVerificationRunStale)` never invoked its callback (and so never shelled out) for a
    // task with zero verification runs, the common case.
    const runs = listVerificationRuns(id);
    const resolvedHead = runs.length > 0 ? taskHeadCommit(data) : null;
    const staleRuns = runs.filter((r) => isVerificationRunStale(r, resolvedHead, data));
    if (staleRuns.length > 0) {
      const ids = staleRuns.map((r) => r.id).join(", ");
      console.error(
        `Warning: ${id} has ${staleRuns.length} stale verification run(s) (${ids}) -- recorded against a commit that is no longer HEAD. Code has changed since that evidence was produced; consider re-running \`aiqa verify\`.`
      );
    }

    // QA-0058: warn (don't hard-block, same reasoning as the stale-verification-run warning above)
    // when this task carries a change-scope manifest (`aiqa scope set`) and the actual git diff
    // against its recorded baseline touches files outside that declared scope. This is exactly the
    // failure mode the manifest exists to catch -- an implementer drifting into unrelated files
    // makes review much harder -- but a task can still legitimately need to touch more than it
    // originally expected, so it's surfaced as a warning at completion time, not a gate.
    const scopeCheck = computeScopeCheck(id);
    if (scopeCheck.manifestSet && scopeCheck.checked && scopeCheck.outOfScopeFiles.length > 0) {
      console.error(
        `Warning: ${id} has a change-scope manifest, but ${scopeCheck.outOfScopeFiles.length} changed file(s) fall outside it: ${scopeCheck.outOfScopeFiles.join(", ")}. Review whether this task's scope grew, or the manifest (\`aiqa scope set\`) needs updating.`
      );
    }

    // FEAT-10 (QA-0062): warn (don't hard-block, same reasoning as the stale-verification-run and
    // scope-drift warnings above) when this task declares a repo/branch and `aiqa done` is being
    // run from a checkout that doesn't match -- the failure mode this guards against is an agent
    // running commands from the wrong clone/branch entirely, or a working tree contaminated by
    // unrelated dirty changes.
    const repoBinding = checkRepoBinding(id);
    for (const warning of formatRepoBindingWarnings(id, repoBinding)) {
      console.error(`Warning: ${warning}`);
    }

    const updatedBody = appendUnderHeading(body, "## History", `- ${nowIso()}: done`);
    updateTask(id, { ...data, status: "done" }, updatedBody, "done", {}, { ctx });
  });
}
