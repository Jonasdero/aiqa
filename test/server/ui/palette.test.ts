import { test, expect } from "bun:test";
import { filterPaletteItems, renderPalette, type PaletteItem } from "../../../src/server/ui/views/palette";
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

// --- filterPaletteItems ------------------------------------------------------

test("filterPaletteItems: an empty query lists the 8 goto items in sidebar order, followed by up to 20 tasks", () => {
  const tasks = [task({ id: "QA-1" }), task({ id: "QA-2" })];
  const items = filterPaletteItems("", tasks);
  expect(items.slice(0, 8)).toEqual([
    { kind: "goto", label: "Go to Inbox", view: "inbox" },
    { kind: "goto", label: "Go to Activity", view: "activity" },
    { kind: "goto", label: "Go to Backlog", view: "backlog" },
    { kind: "goto", label: "Go to Board", view: "board" },
    { kind: "goto", label: "Go to Search", view: "search" },
    { kind: "goto", label: "Go to Papercuts", view: "papercuts" },
    { kind: "goto", label: "Go to Projects", view: "projects" },
    { kind: "goto", label: "Go to Stats", view: "stats" },
  ]);
  expect(items.slice(8)).toEqual([{ kind: "task", task: tasks[0] }, { kind: "task", task: tasks[1] }]);
});

test("filterPaletteItems: an empty query caps tasks at 20", () => {
  const tasks = Array.from({ length: 30 }, (_, i) => task({ id: `QA-${i}` }));
  const items = filterPaletteItems("", tasks);
  expect(items.filter((i) => i.kind === "task")).toHaveLength(20);
});

test("filterPaletteItems: a query matches task ids case-insensitively", () => {
  const tasks = [task({ id: "QA-0099" }), task({ id: "QA-0002" })];
  const items = filterPaletteItems("qa-0099", tasks);
  expect(items).toEqual([{ kind: "task", task: tasks[0] }]);
});

test("filterPaletteItems: a query matches task titles case-insensitively", () => {
  const tasks = [task({ id: "QA-1", title: "Fix Boundary Matcher" }), task({ id: "QA-2", title: "Other" })];
  const items = filterPaletteItems("boundary", tasks);
  expect(items).toEqual([{ kind: "task", task: tasks[0] }]);
});

test("filterPaletteItems: a query also filters goto items by label", () => {
  const items = filterPaletteItems("board", []);
  expect(items).toEqual([{ kind: "goto", label: "Go to Board", view: "board" }]);
});

test("filterPaletteItems: a query matching nothing returns an empty list", () => {
  const items = filterPaletteItems("nonexistent-zzz", [task({ id: "QA-1", title: "Something" })]);
  expect(items).toEqual([]);
});

test("filterPaletteItems: a non-empty query caps matching tasks at 20", () => {
  const tasks = Array.from({ length: 30 }, (_, i) => task({ id: `QA-${i}`, title: "match-me" }));
  const items = filterPaletteItems("match", tasks);
  expect(items.filter((i) => i.kind === "task")).toHaveLength(20);
});

// --- filterPaletteItems: lowercased-index caching (PERF-12: 197/120/119/120ms per keystroke on
// 1130 tasks was `.toLowerCase()` being redone for every task on every character) ----------------

test("filterPaletteItems: caches its lowercased index per tasks-array identity -- an in-place title edit without a new board array isn't reflected until the array reference itself changes", () => {
  const tasks = [task({ id: "QA-1", title: "Alpha" })];
  expect(filterPaletteItems("alpha", tasks)).toHaveLength(1); // primes the cache for this array
  tasks[0].title = "Changed"; // mutated in place -- no new board load, so no new array reference
  expect(filterPaletteItems("alpha", tasks)).toHaveLength(1); // stale cache still matches "alpha"
  const freshTasks = [tasks[0]]; // a real board reload always produces a brand-new array
  expect(filterPaletteItems("alpha", freshTasks)).toHaveLength(0); // recomputed: title is "Changed" now
});

// --- renderPalette ------------------------------------------------------------

test("renderPalette: renders a goto row wired to palette-goto with its view", () => {
  const items: PaletteItem[] = [{ kind: "goto", label: "Go to Board", view: "board" }];
  const html = renderPalette("", items, 0);
  expect(html).toContain(`data-action="palette-goto"`);
  expect(html).toContain(`data-view="board"`);
  expect(html).toContain("Go to Board");
});

test("renderPalette: renders a task row wired to palette-open-task with its id and title", () => {
  const items: PaletteItem[] = [{ kind: "task", task: task({ id: "QA-0007", title: "A task" }) }];
  const html = renderPalette("", items, 0);
  expect(html).toContain(`data-action="palette-open-task"`);
  expect(html).toContain(`data-id="QA-0007"`);
  expect(html).toContain("QA-0007");
  expect(html).toContain("A task");
});

test("renderPalette: marks only the item at activeIndex as active", () => {
  const items: PaletteItem[] = [
    { kind: "goto", label: "Go to Board", view: "board" },
    { kind: "goto", label: "Go to Search", view: "search" },
  ];
  const html = renderPalette("", items, 1);
  const results = html.slice(html.indexOf(`class="palette-results"`));
  expect(results).toContain(`data-index="0">`);
  expect(results.split(`data-index="0"`)[0].includes("active")).toBe(false);
  // the second item includes "active" in its class list
  const secondItemStart = results.indexOf(`data-index="1"`);
  const secondItemChunk = results.slice(results.lastIndexOf(`class="palette-item`, secondItemStart), secondItemStart + 20);
  expect(secondItemChunk).toContain("active");
});

test("renderPalette: an empty items list renders the 'No matches.' placeholder", () => {
  const html = renderPalette("zzz", [], 0);
  expect(html).toContain("No matches.");
});

test("renderPalette: escapes html in the query and in task ids/titles", () => {
  const html = renderPalette(`<b>x</b>`, [{ kind: "task", task: task({ id: "QA-1", title: `<i>evil</i>` }) }], 0);
  expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  expect(html).toContain("&lt;i&gt;evil&lt;/i&gt;");
  expect(html).not.toContain("<i>evil</i>");
});

test("renderPalette: renders an overlay wired to close on outside click, panel itself a no-op", () => {
  const html = renderPalette("", [], 0);
  expect(html).toContain(`data-action="close-palette"`);
  expect(html).toContain(`data-action="noop" data-role="palette-panel"`);
});

// --- Task D: ARIA combobox/listbox pattern ------------------------------------------------------

test("renderPalette: the input is a combobox wired to the listbox and reflects aria-expanded", () => {
  const html = renderPalette("", [], 0);
  expect(html).toContain(`role="combobox"`);
  expect(html).toContain(`aria-expanded="true"`);
  expect(html).toContain(`aria-autocomplete="list"`);
  expect(html).toMatch(/data-role="palette-input"[^>]*aria-controls="([\w-]+)"/);
});

test("renderPalette: the results container is a listbox whose id matches the input's aria-controls", () => {
  const items: PaletteItem[] = [{ kind: "goto", label: "Go to Board", view: "board" }];
  const html = renderPalette("", items, 0);
  const controls = html.match(/aria-controls="([\w-]+)"/)?.[1];
  expect(controls).toBeTruthy();
  expect(html).toContain(`id="${controls}" role="listbox"`);
});

test("renderPalette: each item is an option with a unique id, active item aria-selected=true, others false", () => {
  const items: PaletteItem[] = [
    { kind: "goto", label: "Go to Board", view: "board" },
    { kind: "goto", label: "Go to Search", view: "search" },
  ];
  const html = renderPalette("", items, 1);
  expect(html).toContain(`id="palette-item-0" role="option" aria-selected="false"`);
  expect(html).toContain(`id="palette-item-1" role="option" aria-selected="true"`);
});

test("renderPalette: aria-activedescendant on the input points at the active item's id", () => {
  const items: PaletteItem[] = [
    { kind: "goto", label: "Go to Board", view: "board" },
    { kind: "goto", label: "Go to Search", view: "search" },
  ];
  const html = renderPalette("", items, 1);
  expect(html).toContain(`aria-activedescendant="palette-item-1"`);
});

test("renderPalette: a zero-results empty state omits aria-activedescendant (no item exists to point at)", () => {
  const html = renderPalette("zzz", [], 0);
  expect(html).not.toContain("aria-activedescendant=\"palette-item");
  const inputTag = html.slice(html.indexOf("<input"), html.indexOf("/>", html.indexOf("<input")));
  expect(inputTag).not.toContain("aria-activedescendant");
});
