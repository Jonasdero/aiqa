import { test, expect } from "bun:test";
import { cardHtml, epicProgressHtml, parentChipHtml } from "../../../src/server/ui/util";
import { renderBoard, resolveTabbablePosition, visualColumns } from "../../../src/server/ui/views/board";
import type { TaskSummary, BoardData } from "../../../src/server/ui/api";

function baseTask(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "QA-0001", type: "feature", project: "aiqa", status: "in_progress", risk: "medium", priority: 1,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "no", created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z",
    title: "Sample task", parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

// --- epicProgressHtml --------------------------------------------------------

test("epicProgressHtml: null progress renders nothing", () => {
  expect(epicProgressHtml(null)).toBe("");
});

test("epicProgressHtml: zero total renders nothing", () => {
  expect(epicProgressHtml({ done: 0, total: 0 })).toBe("");
});

test("epicProgressHtml: partial progress renders a done/total label and a proportional fill width", () => {
  const html = epicProgressHtml({ done: 1, total: 4 });
  expect(html).toContain("1/4");
  expect(html).toContain("width:25%");
  expect(html).toContain("card-epic-progress");
});

test("epicProgressHtml: full progress renders a 100% fill", () => {
  const html = epicProgressHtml({ done: 3, total: 3 });
  expect(html).toContain("3/3");
  expect(html).toContain("width:100%");
});

// --- parentChipHtml -----------------------------------------------------------

test("parentChipHtml: null parent_id renders nothing", () => {
  expect(parentChipHtml(null)).toBe("");
});

test("parentChipHtml: a parent_id renders a clickable chip wired to open that parent task", () => {
  const html = parentChipHtml("QA-0012");
  expect(html).toContain("in QA-0012");
  expect(html).toContain(`data-action="open-task"`);
  expect(html).toContain(`data-id="QA-0012"`);
});

// --- cardHtml integration -----------------------------------------------------

test("cardHtml: an epic task with childProgress shows the progress badge", () => {
  const task = baseTask({ id: "QA-0020", role: "epic", childProgress: { done: 2, total: 5 } });
  const html = cardHtml(task);
  expect(html).toContain("card-epic-progress");
  expect(html).toContain("2/5");
});

test("cardHtml: a non-epic task never shows the progress badge even if childProgress is present", () => {
  const task = baseTask({ id: "QA-0021", role: "task", childProgress: { done: 2, total: 5 } });
  const html = cardHtml(task);
  expect(html).not.toContain("card-epic-progress");
});

test("cardHtml: an epic with no children yet renders no progress badge", () => {
  const task = baseTask({ id: "QA-0022", role: "epic", childProgress: null });
  const html = cardHtml(task);
  expect(html).not.toContain("card-epic-progress");
});

test("cardHtml: a subtask with a parent_id shows a parent chip", () => {
  const task = baseTask({ id: "QA-0013", parent_id: "QA-0012" });
  const html = cardHtml(task);
  expect(html).toContain("card-parent-chip");
  expect(html).toContain("in QA-0012");
});

test("cardHtml: a task without a parent_id shows no parent chip", () => {
  const task = baseTask({ id: "QA-0014", parent_id: null });
  const html = cardHtml(task);
  expect(html).not.toContain("card-parent-chip");
});

// --- cardHtml: status encoding (no decorative left-border stripe -- a real dot, always) --------

test("cardHtml: never uses a left-border stripe as status encoding", () => {
  const html = cardHtml(baseTask({ status: "blocked" }));
  expect(html).not.toContain("--card-accent");
  expect(html).not.toContain("border-left");
});

test("cardHtml: always carries a status dot colored by the task's status", () => {
  const html = cardHtml(baseTask({ status: "blocked" }));
  expect(html).toContain("card-status-dot");
  expect(html).toContain("var(--status-blocked, var(--fg-muted))");
});

test("cardHtml: the statusChip option adds a text chip with the status label (for contexts with no column to imply status, e.g. search)", () => {
  const withoutChip = cardHtml(baseTask({ status: "blocked" }));
  expect(withoutChip).not.toContain("card-status-chip");
  const withChip = cardHtml(baseTask({ status: "blocked" }), { statusChip: true });
  expect(withChip).toContain("card-status-chip");
  expect(withChip).toContain("Blocked");
});

// --- renderBoard integration ---------------------------------------------------

test("renderBoard: an epic card in a board column carries its progress badge through to the rendered board", () => {
  const data: BoardData = {
    statuses: ["backlog", "in_progress"],
    columns: [
      { status: "in_progress", tasks: [baseTask({ id: "QA-0030", role: "epic", childProgress: { done: 1, total: 2 } })] },
    ],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const html = renderBoard(data, null, new Set());
  expect(html).toContain("card-epic-progress");
  expect(html).toContain("1/2");
});

// --- renderBoard: loading vs. genuinely-empty (board === null must not read as "no tasks") -----

test("renderBoard: board === null (board hasn't loaded yet) renders a loading skeleton, not the empty-state message", () => {
  const html = renderBoard(null, null, new Set());
  expect(html).not.toContain("No tasks yet");
  expect(html).toContain("board-skeleton");
});

// --- Task C: every view exposes exactly one heading ---------------------------------------------

test("renderBoard: every render path (loading, empty, populated) carries exactly one h1", () => {
  expect((renderBoard(null, null, new Set()).match(/<h1/g) ?? []).length).toBe(1);
  const empty: BoardData = { statuses: [], columns: [], auditEnabled: false, projects: [] };
  expect((renderBoard(empty, null, new Set()).match(/<h1/g) ?? []).length).toBe(1);
  const populated: BoardData = {
    statuses: ["backlog"],
    columns: [{ status: "backlog", tasks: [baseTask()] }],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  expect((renderBoard(populated, null, new Set()).match(/<h1/g) ?? []).length).toBe(1);
});

test("renderBoard: board loaded with zero columns (genuinely no tasks anywhere) renders the empty-state message", () => {
  const data: BoardData = { statuses: [], columns: [], auditEnabled: false, projects: [] };
  const html = renderBoard(data, null, new Set());
  expect(html).toContain("No tasks yet");
  expect(html).not.toContain("board-skeleton");
});

// --- renderBoard: per-column card cap (fully-materializing 486 cards in one column was the
// backlog's real-world size in the live audit) ---------------------------------------------------

function manyTasks(status: string, n: number): TaskSummary[] {
  return Array.from({ length: n }, (_, i) => baseTask({ id: `QA-${1000 + i}`, status }));
}

test("renderBoard: caps a column's rendered cards at 50 and shows a 'show more' footer with the remaining count", () => {
  const data: BoardData = {
    statuses: ["backlog"],
    columns: [{ status: "backlog", tasks: manyTasks("backlog", 62) }],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const html = renderBoard(data, null, new Set());
  expect((html.match(/data-action="open-task"/g) ?? []).length).toBe(50);
  expect(html).toContain('data-action="show-more-column"');
  expect(html).toContain("12 more");
});

test("renderBoard: a column under the cap renders every card and shows no footer", () => {
  const data: BoardData = {
    statuses: ["backlog"],
    columns: [{ status: "backlog", tasks: manyTasks("backlog", 10) }],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const html = renderBoard(data, null, new Set());
  expect((html.match(/data-action="open-task"/g) ?? []).length).toBe(10);
  expect(html).not.toContain('data-action="show-more-column"');
});

test("renderBoard: a column marked expanded renders every card even past the cap, with no footer", () => {
  const data: BoardData = {
    statuses: ["backlog"],
    columns: [{ status: "backlog", tasks: manyTasks("backlog", 62) }],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const html = renderBoard(data, null, new Set(), "priority", {}, new Set(["backlog"]));
  expect((html.match(/data-action="open-task"/g) ?? []).length).toBe(62);
  expect(html).not.toContain('data-action="show-more-column"');
});

// --- cardHtml: roving tabindex (exactly one card in the board's Tab order) --------------------

test("cardHtml: tabbable option renders tabindex=0", () => {
  const html = cardHtml(baseTask(), { tabbable: true });
  expect(html).toContain('tabindex="0"');
});

test("cardHtml: omitting tabbable (or passing false) renders tabindex=-1", () => {
  expect(cardHtml(baseTask())).toContain('tabindex="-1"');
  expect(cardHtml(baseTask(), { tabbable: false })).toContain('tabindex="-1"');
});

// --- resolveTabbablePosition -----------------------------------------------------------------

function threeCols() {
  return [
    { status: "s0", tasks: [] as TaskSummary[] },
    { status: "s1", tasks: [baseTask({ id: "QA-1" }), baseTask({ id: "QA-2" })] },
    { status: "s2", tasks: [baseTask({ id: "QA-3" })] },
  ];
}

test("resolveTabbablePosition: null selection falls back to the first card in the first non-empty column", () => {
  expect(resolveTabbablePosition(null, threeCols())).toEqual({ col: 1, row: 0 });
});

test("resolveTabbablePosition: a valid selection is used as-is", () => {
  expect(resolveTabbablePosition({ col: 2, row: 0 }, threeCols())).toEqual({ col: 2, row: 0 });
});

test("resolveTabbablePosition: a selection pointing past the board (stale) falls back to the first non-empty column", () => {
  expect(resolveTabbablePosition({ col: 5, row: 9 }, threeCols())).toEqual({ col: 1, row: 0 });
});

test("resolveTabbablePosition: an all-empty board has no tabbable card", () => {
  const cols = [{ status: "s0", tasks: [] as TaskSummary[] }];
  expect(resolveTabbablePosition(null, cols)).toBeNull();
});

// --- renderBoard: exactly one card is ever tabindex=0 -----------------------------------------

test("renderBoard: exactly one card is tabindex=0, the rest are tabindex=-1", () => {
  const data: BoardData = {
    statuses: ["backlog", "in_progress"],
    columns: [
      { status: "backlog", tasks: [baseTask({ id: "QA-1" }), baseTask({ id: "QA-2" })] },
      { status: "in_progress", tasks: [baseTask({ id: "QA-3" })] },
    ],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const html = renderBoard(data, null, new Set());
  expect((html.match(/tabindex="0"/g) ?? []).length).toBe(1);
  expect((html.match(/tabindex="-1"/g) ?? []).length).toBe(2);
});

test("renderBoard: the tabbable card follows an explicit selection", () => {
  const data: BoardData = {
    statuses: ["backlog", "in_progress"],
    columns: [
      { status: "backlog", tasks: [baseTask({ id: "QA-1" }), baseTask({ id: "QA-2" })] },
      { status: "in_progress", tasks: [baseTask({ id: "QA-3" })] },
    ],
    auditEnabled: false,
    projects: ["aiqa"],
  };
  const inProgressCol = visualColumns(data).findIndex((c) => c.status === "in_progress");
  const html = renderBoard(data, { col: inProgressCol, row: 0 }, new Set());
  const idx = html.indexOf('data-id="QA-3"');
  const qa3 = html.slice(idx, idx + 120);
  expect(qa3).toContain('tabindex="0"');
});
