import { test, expect } from "bun:test";
import { renderEpicBoard, groupIntoLanes } from "../../../src/server/ui/views/epicboard";
import type { TaskSummary } from "../../../src/server/ui/api";

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "QA-0001", type: "feature", project: "aiqa", status: "in_progress", risk: "medium", priority: 1,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "no", created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z",
    title: "Sample task", parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

// Epic swimlane mode has no roving-selection keyboard nav (see main.ts's board-nav comment), so no
// card there needs to be individually tabbable -- this only guards against reintroducing the old
// "every card is tabindex=0" behavior that made a 1148-card board into 1148 tab stops.
test("renderEpicBoard: no card is in the Tab order (no roving nav in swimlane mode)", () => {
  const tasks = [
    task({ id: "QA-EPIC", role: "epic" }),
    task({ id: "QA-1", parent_id: "QA-EPIC", status: "in_progress" }),
    task({ id: "QA-2", parent_id: "QA-EPIC", status: "backlog" }),
  ];
  const lanes = groupIntoLanes(tasks, "priority");
  const html = renderEpicBoard(lanes, ["backlog", "in_progress"], new Set());
  expect(html).not.toContain('tabindex="0"');
  expect((html.match(/tabindex="-1"/g) ?? []).length).toBe(2);
});
