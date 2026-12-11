import { test, expect } from "bun:test";
import { checklistHtml, renderDetail, resultChip } from "../../../src/server/ui/views/detail";
import type { TaskDetail } from "../../../src/server/ui/api";

// --- Subtasks section + Parent meta row (renderDetail) ----------------------

function taskDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    data: {
      id: "QA-0025", type: "feature", project: "aiqa", status: "in_progress", risk: "medium", priority: 100,
      repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
      regression_required: "false", created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z",
      title: "Epic title", parent_id: null, role: "epic", childProgress: null,
    },
    body: "## Context\n\n(none)\n",
    title: "Epic title",
    evidence: [],
    regressions: [],
    parent: null,
    children: [],
    ...overrides,
  };
}

const renderOpts = {
  git: null,
  movePopoverOpen: false,
  banner: null,
  busy: false,
  commentDraft: "",
  criterionDraft: "",
  testPlanDraft: "",
  regressionDraft: { mode: "manual", title: "", command: "", expected: "" },
  subtaskDraft: { mode: "new" as const, title: "", existingId: "" },
  optimisticCheck: null,
};

test("renderDetail: an epic with no children shows the empty-subtasks message and the add form", () => {
  const html = renderDetail({ task: taskDetail(), ...renderOpts });
  expect(html).toContain("No subtasks yet.");
  expect(html).toContain('data-action="add-subtask"');
  expect(html).toContain('data-role="subtask-mode-select"');
});

test("renderDetail: an epic with children renders each child's id/title/status and an open-task link", () => {
  const task = taskDetail({ children: [{ id: "QA-0030", title: "Do the thing", status: "backlog" }] });
  const html = renderDetail({ task, ...renderOpts });
  expect(html).toContain("QA-0030");
  expect(html).toContain("Do the thing");
  expect(html).toContain('data-action="open-task" data-id="QA-0030"');
});

test("renderDetail: mode=existing renders the existing-id input instead of the title input", () => {
  const html = renderDetail({
    task: taskDetail(),
    ...renderOpts,
    subtaskDraft: { mode: "existing", title: "", existingId: "QA-0099" },
  });
  expect(html).toContain('data-role="subtask-existing-input"');
  expect(html).toContain('value="QA-0099"');
  expect(html).not.toContain('data-role="subtask-title-input"');
});

test("renderDetail: a task without a parent has no parent link in its header", () => {
  const html = renderDetail({ task: taskDetail(), ...renderOpts });
  expect(html).not.toContain(">in QA-");
});

test("renderDetail: a task with a parent links to it from the header", () => {
  const task = taskDetail({ parent: { id: "QA-0020", title: "Parent epic", status: "in_progress" } });
  const html = renderDetail({ task, ...renderOpts });
  expect(html).toContain('data-action="open-task" data-id="QA-0020"');
  expect(html).toContain(">in QA-0020<");
});

// --- E. Optimistic checkbox rendering (checklistHtml) -----------------------

const lines = ["- [ ] item one", "- [x] item two"];

test("checklistHtml: an optimisticCheck matching a line flips its rendered checked state", () => {
  // item one is unchecked ([ ]); optimistic flip for index 0 should render it as checked.
  const html = checklistHtml(lines, "acceptance", false, "", { section: "acceptance", index: 0 });
  const liMatches = [...html.matchAll(/<li class="([^"]*)">/g)];
  expect(liMatches[0][1]).toBe("checked"); // flipped from unchecked -> checked
  expect(liMatches[1][1]).toBe("checked"); // item two unaffected, still checked
});

test("checklistHtml: an optimisticCheck for a non-matching index does not flip anything", () => {
  const html = checklistHtml(lines, "acceptance", false, "", { section: "acceptance", index: 1 });
  // index 1 (item two) flips from checked -> unchecked; item one (index 0) stays unchecked.
  const liMatches = [...html.matchAll(/<li class="([^"]*)">/g)];
  expect(liMatches[0][1]).toBe(""); // item one stays unchecked
  expect(liMatches[1][1]).toBe(""); // item two flipped to unchecked
});

test("checklistHtml: an optimisticCheck for a different section does not flip anything", () => {
  const html = checklistHtml(lines, "acceptance", false, "", { section: "test-plan", index: 0 });
  const liMatches = [...html.matchAll(/<li class="([^"]*)">/g)];
  expect(liMatches[0][1]).toBe(""); // unaffected — section mismatch
  expect(liMatches[1][1]).toBe("checked");
});

test("checklistHtml: null optimisticCheck renders the underlying checked state unchanged", () => {
  const html = checklistHtml(lines, "acceptance", false, "", null);
  const liMatches = [...html.matchAll(/<li class="([^"]*)">/g)];
  expect(liMatches[0][1]).toBe("");
  expect(liMatches[1][1]).toBe("checked");
});

test("checklistHtml: undefined optimisticCheck (omitted) renders the underlying checked state unchanged", () => {
  const html = checklistHtml(lines, "acceptance", false, "");
  const liMatches = [...html.matchAll(/<li class="([^"]*)">/g)];
  expect(liMatches[0][1]).toBe("");
  expect(liMatches[1][1]).toBe("checked");
});

// --- G. Result chip neutral-state rendering (resultChip) --------------------

test("resultChip: no Test Result section renders the none state", () => {
  const html = resultChip(new Map());
  expect(html).toContain(`result-chip none`);
  expect(html).toContain("no result yet");
});

test("resultChip: a Test Result section with no Result: line renders the none state", () => {
  const sections = new Map([["Test Result", ["Date: 2026-07-10T12:00:00.000Z"]]]);
  const html = resultChip(sections);
  expect(html).toContain(`result-chip none`);
  expect(html).toContain("no result yet");
});

test("resultChip: Result: pass renders a pass chip", () => {
  const sections = new Map([["Test Result", ["Result: pass"]]]);
  const html = resultChip(sections);
  expect(html).toContain(`result-chip pass`);
  expect(html).toContain("PASS");
});

test("resultChip: Result: fail renders a fail chip", () => {
  const sections = new Map([["Test Result", ["Result: fail"]]]);
  const html = resultChip(sections);
  expect(html).toContain(`result-chip fail`);
  expect(html).toContain("FAIL");
});

test("resultChip: an unexpected result value renders the unknown class with the uppercased label", () => {
  const sections = new Map([["Test Result", ["Result: blocked"]]]);
  const html = resultChip(sections);
  expect(html).toContain(`result-chip unknown`);
  expect(html).toContain("BLOCKED");
});
