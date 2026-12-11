import type { RequestContext } from "../core/context";
import { loadTask, updateTask } from "../core/store";
import { nowIso } from "../core/task";
import { appendUnderHeading, assertNoMarkdownInjection } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";

export function runPass(id: string, note: string, ctx?: RequestContext): void {
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    if (data.status !== "ready_for_manual_test") {
      throw new Error(`Cannot record a test result: ${id} is ${data.status}, not ready_for_manual_test; run \`aiqa move ${id} ready_for_manual_test\` first`);
    }
    assertNoMarkdownInjection(note, "--note", { rejectBullets: true });
    let updatedBody = appendUnderHeading(body, "## Test Result", [`Date: ${nowIso()}`, `Result: pass`, `Evidence: ${note}`]);
    const nextStatus = data.regression_required === "true" ? "needs_regression" : "ready_for_final_review";
    updatedBody = appendUnderHeading(updatedBody, "## History", `- ${nowIso()}: manual test passed - ${note}`);
    updateTask(id, { ...data, status: nextStatus }, updatedBody, "pass", { note, to: nextStatus }, { ctx });
  });
}
