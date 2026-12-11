import { test, expect } from "bun:test";
import type { TaskSummary } from "../../../src/server/ui/api";
import {
  openPalette,
  closePalette,
  activatePaletteSelection,
  handlePaletteKeydown,
  type PaletteHost,
  type PaletteState,
} from "../../../src/server/ui/palette-controller";

// Extracted from main.ts (QA-0035): the palette's open/close/filter/activate behavior can now be
// exercised directly against a small fake host instead of only indirectly through main.ts's DOM
// event wiring — these tests pin the exact behavior that used to live inline in main.ts.

function summary(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    id: "QA-0001", type: "bug", project: "photon", status: "backlog", risk: "low", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "", updated_at: "", title: "Untitled",
    parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

function makeHost(tasks: TaskSummary[] = []) {
  const state: PaletteState = { paletteOpen: false, paletteQuery: "", paletteActiveIndex: 5 };
  const calls: { renders: number; goTo: string[]; opened: string[] } = { renders: 0, goTo: [], opened: [] };
  const host: PaletteHost = {
    state,
    allBoardTasks: () => tasks,
    render: () => { calls.renders++; },
    goToView: (view) => { calls.goTo.push(view); },
    openTask: (id) => { calls.opened.push(id); },
  };
  return { host, state, calls };
}

test("openPalette: opens, clears the query, resets the active index, and re-renders", () => {
  const { host, state, calls } = makeHost();
  openPalette(host);
  expect(state.paletteOpen).toBe(true);
  expect(state.paletteQuery).toBe("");
  expect(state.paletteActiveIndex).toBe(0);
  expect(calls.renders).toBe(1);
});

test("closePalette: closes and re-renders", () => {
  const { host, state, calls } = makeHost();
  state.paletteOpen = true;
  closePalette(host);
  expect(state.paletteOpen).toBe(false);
  expect(calls.renders).toBe(1);
});

test("activatePaletteSelection: a 'goto' item closes the palette and navigates", () => {
  const { host, state, calls } = makeHost();
  state.paletteOpen = true;
  state.paletteQuery = "";
  state.paletteActiveIndex = 0; // first goto item is "Go to Inbox"
  activatePaletteSelection(host);
  expect(state.paletteOpen).toBe(false);
  expect(calls.goTo).toEqual(["inbox"]);
  expect(calls.opened).toEqual([]);
});

test("activatePaletteSelection: a task item closes the palette and opens the task", () => {
  const tasks = [summary({ id: "QA-0042", title: "Fix the thing" })];
  const { host, state, calls } = makeHost(tasks);
  state.paletteOpen = true;
  state.paletteQuery = "0042";
  state.paletteActiveIndex = 0;
  activatePaletteSelection(host);
  expect(state.paletteOpen).toBe(false);
  expect(calls.opened).toEqual(["QA-0042"]);
  expect(calls.goTo).toEqual([]);
});

test("activatePaletteSelection: out-of-range active index is a no-op", () => {
  const { host, state, calls } = makeHost();
  state.paletteOpen = true;
  state.paletteActiveIndex = 999;
  activatePaletteSelection(host);
  expect(state.paletteOpen).toBe(true);
  expect(calls.goTo).toEqual([]);
  expect(calls.opened).toEqual([]);
});

test("handlePaletteKeydown: returns false (does not consume the event) when the palette is closed", () => {
  const { host } = makeHost();
  const ev = { key: "ArrowDown", preventDefault: () => {} } as unknown as KeyboardEvent;
  expect(handlePaletteKeydown(ev, host)).toBe(false);
});

test("handlePaletteKeydown: Escape closes the palette and consumes the event", () => {
  const { host, state } = makeHost();
  state.paletteOpen = true;
  const ev = { key: "Escape", preventDefault: () => {} } as unknown as KeyboardEvent;
  expect(handlePaletteKeydown(ev, host)).toBe(true);
  expect(state.paletteOpen).toBe(false);
});

test("handlePaletteKeydown: ArrowDown/ArrowUp move the active index clamped to the filtered item count", () => {
  const { host, state } = makeHost(); // no tasks -> only the 8 "goto" items are in range
  state.paletteOpen = true;
  state.paletteActiveIndex = 0;
  let prevented = false;
  const down = { key: "ArrowDown", preventDefault: () => { prevented = true; } } as unknown as KeyboardEvent;
  expect(handlePaletteKeydown(down, host)).toBe(true);
  expect(prevented).toBe(true);
  expect(state.paletteActiveIndex).toBe(1);
  // clamp at the top of the list
  state.paletteActiveIndex = 7;
  handlePaletteKeydown(down, host);
  expect(state.paletteActiveIndex).toBe(7);
  const up = { key: "ArrowUp", preventDefault: () => {} } as unknown as KeyboardEvent;
  state.paletteActiveIndex = 0;
  handlePaletteKeydown(up, host);
  expect(state.paletteActiveIndex).toBe(0); // clamp at the bottom
});

test("handlePaletteKeydown: Enter activates the current selection", () => {
  const { host, state, calls } = makeHost();
  state.paletteOpen = true;
  state.paletteActiveIndex = 4; // "Go to Search"
  const ev = { key: "Enter", preventDefault: () => {} } as unknown as KeyboardEvent;
  expect(handlePaletteKeydown(ev, host)).toBe(true);
  expect(calls.goTo).toEqual(["search"]);
  expect(state.paletteOpen).toBe(false);
});

test("handlePaletteKeydown: any other key is swallowed while the palette is open (no fallthrough)", () => {
  const { host, state, calls } = makeHost();
  state.paletteOpen = true;
  const ev = { key: "x", preventDefault: () => {} } as unknown as KeyboardEvent;
  expect(handlePaletteKeydown(ev, host)).toBe(true);
  expect(calls.renders).toBe(0);
  expect(state.paletteOpen).toBe(true);
});
