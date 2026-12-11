import type { RequestContext } from "../core/context";
import { toggleChecklistItem } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { loadTask, updateTask } from "../core/store";

export const CHECK_SECTIONS = {
  acceptance: "## Acceptance Criteria",
  "test-plan": "## Manual Test Plan",
} as const;

export type CheckSection = keyof typeof CHECK_SECTIONS;

export function isCheckSection(s: string): s is CheckSection {
  return s in CHECK_SECTIONS;
}

export function runCheck(id: string, section: CheckSection, index: number, ctx?: RequestContext): void {
  withMutationLock(() => {
    const { data, body } = loadTask(id);
    const updatedBody = toggleChecklistItem(body, CHECK_SECTIONS[section], index);
    updateTask(id, data, updatedBody, "check", { section, index }, { ctx });
  });
}
