import type { RequestContext } from "../core/context";
import { createRegression, listRegressions, loadTask, taskExists, updateTask } from "../core/store";
import { nowIso } from "../core/task";
import { appendUnderHeading, assertSingleLine } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";

export function runRegressionAdd(taskId: string, flags: Record<string, string | boolean>, ctx?: RequestContext): string {
  if (!flags.manual && !flags.command) throw new Error("Either --manual or --command is required");
  if (flags.manual && typeof flags.command === "string" && flags.command.length > 0) {
    throw new Error("--manual and --command are mutually exclusive");
  }
  if (!flags.manual && !(typeof flags.command === "string" && flags.command.length > 0)) {
    throw new Error("--command requires a non-empty value");
  }
  if (!taskExists(taskId)) throw new Error(`Task not found: ${taskId}`);

  const title = typeof flags.title === "string" ? flags.title : "(untitled regression)";
  const command = typeof flags.command === "string" ? flags.command : "";
  const expected = typeof flags.expected === "string" ? flags.expected : "";
  assertSingleLine(title, "--title");
  assertSingleLine(command, "--command");
  assertSingleLine(expected, "--expected");
  const mode = flags.manual ? "manual" : "command";

  return withMutationLock(() => {
    const currentStatus = loadTask(taskId).data.status;
    const promote = currentStatus === "needs_regression" ? "ready_for_final_review" : null;
    const regId = createRegression(taskId, { mode, command, expected, title, created_at: nowIso() }, promote, ctx);

    // Plan correction: createRegression has no body parameter and does not link the regression back
    // into the task's `## Regression` section. Restore that link with a follow-up store write so
    // `readTask(taskFilePath(taskId)).body` still contains the regression id, as regression.test.ts asserts.
    const { data, body } = loadTask(taskId);
    const updatedBody = appendUnderHeading(body, "## Regression", `- ${regId}: ${title}`);
    updateTask(taskId, data, updatedBody, "regression_add", { reg_id: regId }, { ctx });

    return regId;
  });
}

export function runRegressionList(): { id: string; taskId: string; title: string }[] {
  return listRegressions();
}
