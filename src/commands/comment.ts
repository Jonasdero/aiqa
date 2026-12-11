import type { RequestContext } from "../core/context";
import { appendUnderHeading, assertNoMarkdownInjection } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { loadTask, updateTask } from "../core/store";
import { nowIso } from "../core/task";

export function runComment(id: string, text: string, ctx?: RequestContext): void {
  if (!text.trim()) throw new Error("Comment text is required");
  assertNoMarkdownInjection(text, "Comment text", { rejectBullets: true });
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    const updatedBody = appendUnderHeading(body, "## Comments", `- ${nowIso()}: ${text}`);
    updateTask(id, data, updatedBody, "comment", {}, { ctx });
  });
}
