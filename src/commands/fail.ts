import type { RequestContext } from "../core/context";
import { loadTask, updateTask } from "../core/store";
import { nowIso } from "../core/task";
import { appendUnderHeading, assertNoMarkdownInjection } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";

// Structured failure classification (FEAT-05, QA-0057): an optional, closed set of "what kind of
// problem is this" tags an agent can attach to a fail result so the next agent (or a human triage
// pass) can immediately tell a genuine product defect apart from flaky/environment/spec noise,
// without re-reading the whole Evidence prose. Kept local to this command (not promoted to a
// shared core/ enum module the way PapercutCategory is in core/papercut.ts) because only `aiqa
// fail` currently needs it -- promote it if another command grows a need to validate the same set.
export const FAIL_CATEGORIES = [
  "product-defect",
  "flaky",
  "environment",
  "spec-ambiguity",
  "missing-data",
  "tooling",
] as const;
export type FailCategory = (typeof FAIL_CATEGORIES)[number];

export function isValidFailCategory(value: string): value is FailCategory {
  return (FAIL_CATEGORIES as readonly string[]).includes(value);
}

// `category` is optional and deliberately NOT a new tasks-table column: it rides along inside the
// same `## Test Result` block as Date/Result/Evidence, which already lives in the task's `body`
// (a plain TEXT column in core/db.ts) round-tripped by loadTask/updateTask. That gets it recorded,
// persisted, and surfaced by `aiqa show` (which prints the raw body) for free, with no schema
// migration and no changes to TaskData/frontmatter -- mirroring how the existing --note argument
// is stored today.
export function runFail(id: string, note: string, category?: string, ctx?: RequestContext): void {
  if (category !== undefined && !isValidFailCategory(category)) {
    throw new Error(`--category must be one of: ${FAIL_CATEGORIES.join(", ")}`);
  }
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    if (data.status !== "ready_for_manual_test") {
      throw new Error(`Cannot record a test result: ${id} is ${data.status}, not ready_for_manual_test`);
    }
    assertNoMarkdownInjection(note, "--note", { rejectBullets: true });
    const resultLines = [`Date: ${nowIso()}`, `Result: fail`];
    if (category) resultLines.push(`Category: ${category}`);
    resultLines.push(`Evidence: ${note}`);
    let updatedBody = appendUnderHeading(body, "## Test Result", resultLines);
    const historySuffix = category ? ` [${category}]` : "";
    updatedBody = appendUnderHeading(updatedBody, "## History", `- ${nowIso()}: manual test failed - ${note}${historySuffix}`);
    updateTask(id, { ...data, status: "manual_test_failed" }, updatedBody, "fail", { note, category }, { ctx });
  });
}
