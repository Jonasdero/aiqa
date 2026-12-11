import { test, expect } from "bun:test";
import type { TaskSummary } from "../../../src/server/ui/api";
import { age } from "../../../src/server/ui/util";
import { GROUP_ROW_CAP, backlogGroups, inboxGroups, nextAfterVerdict, queueIds, renderQueue } from "../../../src/server/ui/views/queue";

const NOW = new Date(2026, 5, 10, 15, 0, 0).getTime();
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "QA-0001", type: "feature", project: "shop", status: "backlog", risk: "medium", priority: 1,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "no", created_at: ago(30 * DAY), updated_at: ago(HOUR),
    title: "Sample task", parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

const ids = (tasks: TaskSummary[]) => tasks.map((t) => t.id);

test("inboxGroups: groups what waits for the human, the longest wait first, and drops empty groups", () => {
  const groups = inboxGroups(
    [
      task({ id: "T-new", status: "ready_for_manual_test", updated_at: ago(HOUR) }),
      task({ id: "T-old", status: "ready_for_manual_test", updated_at: ago(9 * DAY) }),
      task({ id: "R-1", status: "ready_for_final_review" }),
      task({ id: "W-1", status: "in_progress" }),
      task({ id: "B-1", status: "backlog" }),
    ],
    NOW,
  );
  expect(groups.map((g) => g.label)).toEqual(["To test", "To review"]);
  expect(ids(groups[0].tasks)).toEqual(["T-old", "T-new"]);
  expect(ids(groups[1].tasks)).toEqual(["R-1"]);
});

test("inboxGroups: a task closed today stays in a last group, a task closed before today does not", () => {
  const groups = inboxGroups(
    [
      task({ id: "D-today", status: "done", updated_at: ago(2 * HOUR) }),
      task({ id: "D-old", status: "done", updated_at: ago(2 * DAY) }),
      task({ id: "X-1", status: "blocked" }),
    ],
    NOW,
  );
  expect(groups.map((g) => g.key)).toEqual(["blocked", "cleared"]);
  expect(ids(groups[1].tasks)).toEqual(["D-today"]);
  expect(groups[1].cleared).toBe(true);
});

test("backlogGroups: one group for each project in name order, top priority first, backlog tasks only", () => {
  const groups = backlogGroups([
    task({ id: "S-2", project: "shop", priority: 200 }),
    task({ id: "S-1", project: "shop", priority: 100 }),
    task({ id: "A-1", project: "api", priority: 500 }),
    task({ id: "S-3", project: "shop", status: "in_progress" }),
  ]);
  expect(groups.map((g) => g.label)).toEqual(["api", "shop"]);
  expect(ids(groups[1].tasks)).toEqual(["S-1", "S-2"]);
});

test("queueIds: a long group shows its first rows until the user expands it", () => {
  const tasks = Array.from({ length: GROUP_ROW_CAP + 5 }, (_, i) => task({ id: `B-${String(i).padStart(3, "0")}`, priority: i }));
  const groups = backlogGroups(tasks);
  expect(queueIds(groups, new Set()).length).toBe(GROUP_ROW_CAP);
  expect(queueIds(groups, new Set(["queue:shop"])).length).toBe(GROUP_ROW_CAP + 5);
});

test("nextAfterVerdict: opens the next waiting row, else the row before, and never a cleared row", () => {
  const groups = [
    { key: "test", label: "To test", tasks: [task({ id: "A" }), task({ id: "B" })] },
    { key: "review", label: "To review", tasks: [task({ id: "C" })] },
    { key: "cleared", label: "Cleared today", tasks: [task({ id: "Z" })], cleared: true },
  ];
  const none = new Set<string>();
  expect(nextAfterVerdict(groups, none, "A")).toBe("B");
  expect(nextAfterVerdict(groups, none, "B")).toBe("C");
  expect(nextAfterVerdict(groups, none, "C")).toBe("B");
  expect(nextAfterVerdict(groups, none, "Z")).toBe("A");
  expect(nextAfterVerdict([groups[2]], none, "Z")).toBe(null);
  expect(nextAfterVerdict([{ key: "test", label: "To test", tasks: [task({ id: "A" })] }], none, "A")).toBe(null);
});

test("renderQueue: marks the open row, warns on a long wait, and escapes the title", () => {
  const groups = inboxGroups(
    [
      task({ id: "T-1", status: "ready_for_manual_test", title: "Fix <b> tag", updated_at: ago(9 * DAY), risk: "high" }),
      task({ id: "T-2", status: "ready_for_manual_test", updated_at: ago(2 * HOUR) }),
    ],
    NOW,
  );
  const html = renderQueue({
    title: "Inbox", summary: "2 tasks need you", groups, selectedId: "T-2", expanded: new Set(), showProject: true,
    hint: "", emptyText: "", stampedId: null, nowMs: NOW,
  });
  expect(html).toContain("Fix &lt;b&gt; tag");
  expect(html).toContain(`data-id="T-2" aria-current="true"`);
  expect(html).not.toContain(`data-id="T-1" aria-current`);
  expect(html).toMatch(/class="age old"[^>]*>9 d</);
  expect(html).toMatch(/class="age"[^>]*>2 h</);
});

test("renderQueue: shows a loading state before the first load and the empty text for no rows", () => {
  const base = { title: "Inbox", summary: "", selectedId: null, expanded: new Set<string>(), showProject: true, hint: "", emptyText: "Nothing waits.", stampedId: null, nowMs: NOW };
  // A failed first load must not look like a load that still runs.
  const failed = renderQueue({ ...base, groups: null, failed: true });
  expect(failed).toContain("did not load");
  expect(failed).not.toContain("row-skeleton");
  expect(renderQueue({ ...base, groups: null })).toContain(`aria-busy="true"`);
  expect(renderQueue({ ...base, groups: [] })).toContain("Nothing waits.");
});

test("renderQueue: the DONE stamp animates only on the row that was closed just now", () => {
  const groups = inboxGroups([task({ id: "D-1", status: "done" }), task({ id: "D-2", status: "done" })], NOW);
  const html = renderQueue({
    title: "Inbox", summary: "", groups, selectedId: null, expanded: new Set(), showProject: true,
    hint: "", emptyText: "", stampedId: "D-1", nowMs: NOW,
  });
  expect(html.match(/class="stamp fresh"/g)?.length).toBe(1);
  expect(html.match(/class="stamp"/g)?.length).toBe(1);
});

test("age: rounds down to the largest unit and never goes negative", () => {
  const cases: [number, string, string, number][] = [
    [-5 * HOUR, "now", "just now", 0],
    [30_000, "now", "just now", 0],
    [60_000, "1 min", "1 minute", 0],
    [59 * 60_000, "59 min", "59 minutes", 0],
    [HOUR, "1 h", "1 hour", 0],
    [23 * HOUR, "23 h", "23 hours", 0],
    [DAY, "1 d", "1 day", 1],
    [13 * DAY + 5 * HOUR, "13 d", "13 days", 13],
  ];
  for (const [ms, short, long, days] of cases) expect(age(ago(ms), NOW)).toEqual({ short, long, days });
  expect(age("not a date", NOW)).toEqual({ short: "", long: "", days: 0 });
});
