import type { RequestContext } from "../core/context";
import { CHECK_SECTIONS } from "./check";
import { appendUnderHeading, assertNoMarkdownInjection } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { loadTask, updateTask } from "../core/store";

function addChecklistItem(id: string, heading: string, text: string, command: string, ctx?: RequestContext): void {
  if (!text.trim()) throw new Error("Text is required");
  assertNoMarkdownInjection(text, "Text", { rejectBullets: true });
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    const updatedBody = appendUnderHeading(body, heading, `- [ ] ${text}`);
    updateTask(id, data, updatedBody, command, {}, { ctx });
  });
}

export function runAddCriterion(id: string, text: string, ctx?: RequestContext): void {
  addChecklistItem(id, CHECK_SECTIONS.acceptance, text, "add-criterion", ctx);
}

export function runAddTestPlanItem(id: string, text: string, ctx?: RequestContext): void {
  addChecklistItem(id, CHECK_SECTIONS["test-plan"], text, "add-testplan-item", ctx);
}
