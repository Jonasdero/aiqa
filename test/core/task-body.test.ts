import { test, expect } from "bun:test";
import { buildTaskBody, nowIso, type TaskData } from "../../src/core/task";

function baseData(): TaskData {
  const at = nowIso();
  return {
    id: "QA-0001",
    type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}

// QA-0858 / PC-0401: buildTaskBody used to fall back to a literal `- [ ]` placeholder when no
// criteria/testplan were supplied. That placeholder could never be checked off (parseChecklist
// never counts a text-less checkbox), and combined with store.ts's old `criteria.total === 0` gate
// it permanently blocked `aiqa done` for any task created without --criteria/a template.

test("buildTaskBody with no criteria/testplan opts emits no ghost checkbox line", () => {
  const body = buildTaskBody(baseData(), "Title", "Description");
  expect(body).not.toContain("- [ ]");
  expect(body).toContain("## Acceptance Criteria\n\n\n## Implementation Notes");
  expect(body).toContain("## Manual Test Plan\n\n\n## Test Result");
});

test("buildTaskBody with real criteria/testplan still emits `- [ ] <text>` lines", () => {
  const body = buildTaskBody(baseData(), "Title", "Description", {
    criteria: ["first criterion", "second criterion"],
    testplan: ["manual step one"],
  });
  expect(body).toContain("- [ ] first criterion");
  expect(body).toContain("- [ ] second criterion");
  expect(body).toContain("- [ ] manual step one");
});
