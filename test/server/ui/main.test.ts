import { test, expect } from "bun:test";
import type { BoardData, TaskDetail, TaskSummary } from "../../../src/server/ui/api";

// main.ts is a single top-level-executing module: at import time it queries `#app`, wires
// document/window event listeners, and kicks off an initial `loadBoard()` (which calls `fetch`).
// bun:test runs with no DOM at all (no `document`/`window`/`location` globals), so importing the
// module as-is throws synchronously (`ReferenceError: document is not defined`) before any export
// is even reachable. To exercise the pure functions extracted from it (which have no DOM access
// themselves), we install the minimal fake `document`/`window`/`location` shape the module needs
// to finish evaluating without crashing, and stub `fetch` so the boot-time `loadBoard()` call never
// makes a real network request. This is not jsdom (no library, no real DOM semantics) — it's just
// enough surface for the module's top-level side effects to no-op safely; every test below only
// calls the pure, exported functions.
// A node needs enough surface for main.ts's live-region setup (Task B: aria-live announcements) --
// setAttribute/dataset/className/textContent/appendChild -- on top of the original minimal shape.
const fakeElement = () => {
  const attrs: Record<string, string> = {};
  const children: unknown[] = [];
  let html = "";
  return {
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {},
    setAttribute: (k: string, v: string) => { attrs[k] = v; },
    getAttribute: (k: string) => attrs[k] ?? null,
    appendChild: (child: unknown) => { children.push(child); return child; },
    dataset: {} as Record<string, string>,
    set className(v: string) { attrs.class = v; },
    get className() { return attrs.class ?? ""; },
    textContent: "",
    // Stateful (not a no-op) so render()'s actual output HTML is inspectable via `root.innerHTML`
    // in tests (Task C: landmarks/headings) -- `root` itself resolves to one particular instance of
    // this factory, created once at module import (see main.ts's `document.querySelector("#app")`).
    set innerHTML(v: string) { html = v; },
    get innerHTML() {
      return html;
    },
  };
};
(globalThis as any).document = {
  querySelector: () => fakeElement(),
  addEventListener: () => {},
  removeEventListener: () => {},
  activeElement: null,
  contains: () => false,
  createElement: () => fakeElement(),
  body: fakeElement(),
};
(globalThis as any).window = { addEventListener: () => {}, removeEventListener: () => {} };
(globalThis as any).location = { hash: "" };
(globalThis as any).fetch = () => Promise.reject(new Error("network disabled in tests"));

const {
  resolveDropAction,
  isStaleTaskResponse,
  resolvePassFailNote,
  nextBoardSelection,
  resolveSubtaskAction,
  mergeTaskIntoBoard,
  applyMutationEffects,
  runMutation,
  allBoardTasks,
  sortTasks,
  isStaleDone,
  filterHiddenDone,
  parseUiPrefs,
  boardChanged,
  groupIntoLanes,
  resolveNewTaskType,
  state,
  announce,
  liveRegion,
  bannerAnnouncement,
  dropAnnouncementText,
  render,
  root,
} = await import("../../../src/server/ui/main");
const { renderNewTask } = await import("../../../src/server/ui/views/newtask");
const { moveTargetStatuses } = await import("../../../src/server/ui/util");
const { TASK_KINDS } = await import("../../../src/core/workflow");

function summary(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    id: "QA-0001", type: "bug", project: "photon", status: "backlog", risk: "low", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "", updated_at: "", title: "Untitled",
    parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

// --- A. Drag-to-DONE dispatch (resolveDropAction) --------------------------

test("resolveDropAction: dropping on the done column dispatches a done action", () => {
  const tasks = [summary({ id: "QA-1", status: "in_progress" })];
  expect(resolveDropAction("QA-1", "done", tasks)).toEqual({ kind: "done", id: "QA-1" });
});

test("resolveDropAction: dropping on a non-done column dispatches a move action", () => {
  const tasks = [summary({ id: "QA-1", status: "backlog" })];
  expect(resolveDropAction("QA-1", "in_progress", tasks)).toEqual({ kind: "move", id: "QA-1", status: "in_progress" });
});

test("resolveDropAction: dropping a task back into its own column is a no-op", () => {
  const tasks = [summary({ id: "QA-1", status: "in_progress" })];
  expect(resolveDropAction("QA-1", "in_progress", tasks)).toEqual({ kind: "noop" });
});

test("resolveDropAction: missing id is a no-op", () => {
  const tasks = [summary({ id: "QA-1", status: "backlog" })];
  expect(resolveDropAction(undefined, "in_progress", tasks)).toEqual({ kind: "noop" });
});

test("resolveDropAction: missing status is a no-op", () => {
  const tasks = [summary({ id: "QA-1", status: "backlog" })];
  expect(resolveDropAction("QA-1", undefined, tasks)).toEqual({ kind: "noop" });
});

// --- A2. Workflow-aware illegal drops (resolveDropAction) -------------------
//
// Phase 10 workflow-awareness: a drop is no longer just "own column -> noop, done column -> done,
// anything else -> move" — it must also respect the dragged task's KIND-specific workflow (see
// src/core/workflow.ts). These trace the actual edge-graph rules rather than guessing, per the
// task spec: buildEdges() only adds forward-any edges (i < j in the pipeline) and backward
// rework edges into REENTRY members strictly earlier in the pipeline; anything else is illegal.

test("resolveDropAction: dropping a feature task onto a status that only exists in another workflow is illegal (cross-workflow)", () => {
  // "verifying" only exists in the `operations` pipeline; `feature` routes through `development`,
  // which never has a `verifying` status at all.
  const tasks = [summary({ id: "QA-1", type: "feature", status: "in_progress" })];
  const action = resolveDropAction("QA-1", "verifying", tasks);
  expect(action.kind).toBe("illegal");
  expect((action as { reason: string }).reason.length).toBeGreaterThan(0);
  expect((action as { reason: string }).reason).toContain("development");
});

test("resolveDropAction: dropping a feature task at done onto manual_test_failed is illegal (same workflow, no such edge)", () => {
  // done is the last stage of `development`'s pipeline (no forward edge exists past it), and
  // manual_test_failed is not in REENTRY, so it is never added as a rework target either — done
  // only reworks back to backlog/ready_for_ai/in_progress/ready_for_manual_test.
  const tasks = [summary({ id: "QA-1", type: "feature", status: "done" })];
  const action = resolveDropAction("QA-1", "manual_test_failed", tasks);
  expect(action.kind).toBe("illegal");
  expect((action as { reason: string }).reason.length).toBeGreaterThan(0);
  expect((action as { reason: string }).reason).toContain("development");
});

test("resolveDropAction: a legal backward rework drop still dispatches a move (illegal-drop detection must not over-block)", () => {
  // in_progress is in REENTRY and sits earlier in `development`'s pipeline than
  // ready_for_final_review, so this is a legal rework edge, not an illegal one.
  const tasks = [summary({ id: "QA-1", type: "feature", status: "ready_for_final_review" })];
  expect(resolveDropAction("QA-1", "in_progress", tasks)).toEqual({ kind: "move", id: "QA-1", status: "in_progress" });
});

// --- A3. Workflow-scoped move targets (moveTargetStatuses) ------------------

test("moveTargetStatuses: never includes the current status itself", () => {
  expect(moveTargetStatuses("feature", "in_progress")).not.toContain("in_progress");
});

test("moveTargetStatuses: never includes a MOVE_FORBIDDEN_TARGETS status even when otherwise a legal forward target", () => {
  // From backlog, done/manual_test_failed/needs_regression are all legal FORWARD targets in the
  // development pipeline (any forward skip is allowed) — they must still be filtered out here,
  // since a plain move/drag-drop must never land a task on a status a dedicated command owns.
  const targets = moveTargetStatuses("feature", "backlog");
  expect(targets).not.toContain("done");
  expect(targets).not.toContain("manual_test_failed");
  expect(targets).not.toContain("needs_regression");
});

test("moveTargetStatuses: excludes statuses that aren't legal targets from the current status", () => {
  // manual_test_failed and needs_regression only ever precede ready_for_final_review in the
  // development pipeline — ready_for_final_review can rework back into REENTRY (backlog,
  // ready_for_ai, in_progress, ready_for_manual_test) but has no forward or rework edge to either.
  const targets = moveTargetStatuses("feature", "ready_for_final_review");
  expect(targets).not.toContain("manual_test_failed");
  expect(targets).not.toContain("needs_regression");
});

test("moveTargetStatuses: an operations task offers verifying/rolled_back as forward targets, unavailable to development", () => {
  // PIPELINES.operations = backlog, ready_for_ai, in_progress, verifying, rolled_back,
  // ready_for_final_review, done — verifying/rolled_back are both forward of in_progress here.
  const opsTargets = moveTargetStatuses("operations", "in_progress");
  expect(opsTargets).toContain("verifying");
  expect(opsTargets).toContain("rolled_back");

  // The `development` pipeline never has verifying/rolled_back at all.
  const devTargets = moveTargetStatuses("feature", "in_progress");
  expect(devTargets).not.toContain("verifying");
  expect(devTargets).not.toContain("rolled_back");
});

// --- C. Task-drawer race guard (isStaleTaskResponse) ------------------------

test("isStaleTaskResponse: matching current id and requested id is not stale", () => {
  expect(isStaleTaskResponse("A", "A")).toBe(false);
});

test("isStaleTaskResponse: a slower earlier request resolving after a newer one is stale", () => {
  // openTask(A) then openTask(B) sets state.openTaskId to "B" before A's slow response lands;
  // A's response arrives with requestedId="A", so it must be discarded as stale.
  expect(isStaleTaskResponse("B", "A")).toBe(true);
});

test("isStaleTaskResponse: normal single in-flight call is not stale", () => {
  expect(isStaleTaskResponse("QA-1", "QA-1")).toBe(false);
});

// --- D. Pass/fail guard (resolvePassFailNote) ------------------------------

test("resolvePassFailNote: a task that waits for the manual test takes the trimmed note", () => {
  expect(resolvePassFailNote("ready_for_manual_test", "  looks good  ")).toEqual({ allowed: true, note: "looks good" });
});

test("resolvePassFailNote: any other status is refused", () => {
  expect(resolvePassFailNote("backlog", "some draft")).toEqual({ allowed: false, note: "some draft" });
  expect(resolvePassFailNote("in_progress", "")).toEqual({ allowed: false, note: "" });
});

test("resolvePassFailNote: a note of spaces only is an empty note", () => {
  expect(resolvePassFailNote("ready_for_manual_test", "   ")).toEqual({ allowed: true, note: "" });
});

// --- F. Board keyboard nav clamping (nextBoardSelection) --------------------

function cols() {
  return [
    { status: "s0", tasks: Array(2).fill({}) },
    { status: "s1", tasks: Array(0).fill({}) },
    { status: "s2", tasks: Array(3).fill({}) },
  ];
}

test("nextBoardSelection: l moves right through columns and clamps at the last column", () => {
  const c = cols();
  let sel = nextBoardSelection("l", { col: 0, row: 0 }, c);
  expect(sel).toEqual({ col: 1, row: 0 });
  sel = nextBoardSelection("l", sel, c);
  expect(sel).toEqual({ col: 2, row: 0 });
  sel = nextBoardSelection("l", sel, c); // no wrap past the last column
  expect(sel).toEqual({ col: 2, row: 0 });
});

test("nextBoardSelection: h clamps at the first column (no negative index)", () => {
  const c = cols();
  const sel = nextBoardSelection("h", { col: 0, row: 0 }, c);
  expect(sel).toEqual({ col: 0, row: 0 });
});

test("nextBoardSelection: j with no prior selection does not advance the row", () => {
  const c = cols();
  expect(nextBoardSelection("j", null, c)).toEqual({ col: 0, row: 0 });
});

test("nextBoardSelection: k with no prior selection does not throw and returns the default", () => {
  const c = cols();
  expect(nextBoardSelection("k", null, c)).toEqual({ col: 0, row: 0 });
});

test("nextBoardSelection: j advances the row up to the column's last task and clamps there", () => {
  const c = cols();
  let sel = nextBoardSelection("j", { col: 0, row: 0 }, c);
  expect(sel).toEqual({ col: 0, row: 1 });
  sel = nextBoardSelection("j", sel, c); // col0 has 2 tasks -> max row index 1
  expect(sel).toEqual({ col: 0, row: 1 });
});

test("nextBoardSelection: k clamps the row at 0", () => {
  const c = cols();
  const sel = nextBoardSelection("k", { col: 0, row: 0 }, c);
  expect(sel).toEqual({ col: 0, row: 0 });
});

test("nextBoardSelection: moving into a 0-task column clamps the row to 0", () => {
  const c = cols();
  const sel = nextBoardSelection("l", { col: 0, row: 1 }, c);
  expect(sel).toEqual({ col: 1, row: 0 });
});

test("nextBoardSelection: moving back out of a 0-task column into one with tasks re-clamps correctly", () => {
  const c = cols();
  const sel = nextBoardSelection("h", { col: 1, row: 0 }, c);
  expect(sel).toEqual({ col: 0, row: 0 });
});

test("nextBoardSelection: an unrecognized key returns the current selection unchanged", () => {
  const c = cols();
  const current = { col: 1, row: 0 };
  expect(nextBoardSelection("x", current, c)).toBe(current);
});

// --- Arrow-key aliases for h/j/k/l board navigation --------------------------

test("nextBoardSelection: ArrowRight is an alias for l", () => {
  const c = cols();
  expect(nextBoardSelection("ArrowRight", { col: 0, row: 0 }, c)).toEqual({ col: 1, row: 0 });
});

test("nextBoardSelection: ArrowLeft is an alias for h", () => {
  const c = cols();
  expect(nextBoardSelection("ArrowLeft", { col: 2, row: 0 }, c)).toEqual({ col: 1, row: 0 });
});

test("nextBoardSelection: ArrowDown is an alias for j", () => {
  const c = cols();
  expect(nextBoardSelection("ArrowDown", { col: 0, row: 0 }, c)).toEqual({ col: 0, row: 1 });
});

test("nextBoardSelection: ArrowUp is an alias for k", () => {
  const c = cols();
  expect(nextBoardSelection("ArrowUp", { col: 0, row: 1 }, c)).toEqual({ col: 0, row: 0 });
});

// --- H. Subtasks add/link form dispatch (resolveSubtaskAction) --------------

test("resolveSubtaskAction: mode=existing with a filled id dispatches a link action against the child", () => {
  const action = resolveSubtaskAction("QA-0025", "aiqa", { mode: "existing", title: "", existingId: "QA-0099" });
  expect(action).toEqual({ kind: "link", childId: "QA-0099", parentId: "QA-0025" });
});

test("resolveSubtaskAction: mode=existing trims the id and treats blank as a no-op", () => {
  expect(resolveSubtaskAction("QA-0025", "aiqa", { mode: "existing", title: "", existingId: "  " })).toEqual({
    kind: "noop",
  });
  expect(resolveSubtaskAction("QA-0025", "aiqa", { mode: "existing", title: "", existingId: "  QA-1  " })).toEqual({
    kind: "link",
    childId: "QA-1",
    parentId: "QA-0025",
  });
});

test("resolveSubtaskAction: mode=new with a filled title dispatches a create action pre-linked to the parent", () => {
  const action = resolveSubtaskAction("QA-0025", "aiqa", { mode: "new", title: "Do the thing", existingId: "" });
  expect(action).toEqual({
    kind: "create",
    parentId: "QA-0025",
    project: "aiqa",
    title: "Do the thing",
    description: "Subtask of QA-0025.",
  });
});

test("resolveSubtaskAction: mode=new with a blank title is a no-op", () => {
  expect(resolveSubtaskAction("QA-0025", "aiqa", { mode: "new", title: "   ", existingId: "" })).toEqual({
    kind: "noop",
  });
});

// --- I. Single-task board patch (mergeTaskIntoBoard) ------------------------
//
// PERF-03: after a comment/checkbox/move mutation, runMutation now refetches just the one affected
// task (api.getTask) and folds it into client state via mergeTaskIntoBoard instead of always
// re-hitting /api/board — these cover that merge in isolation, independent of any DOM/network.

function board(columns: { status: string; tasks: TaskSummary[] }[]): BoardData {
  return { statuses: columns.map((c) => c.status), columns, auditEnabled: false, projects: [] };
}

test("mergeTaskIntoBoard: an in-column field update (e.g. a comment) replaces the task without moving it", () => {
  const b = board([
    { status: "backlog", tasks: [summary({ id: "QA-1", priority: 100 }), summary({ id: "QA-2", priority: 200 })] },
  ]);
  const updated = summary({ id: "QA-1", priority: 100, title: "Edited title" });
  const merged = mergeTaskIntoBoard(b, updated);
  expect(merged.columns).toEqual([
    { status: "backlog", tasks: [updated, summary({ id: "QA-2", priority: 200 })] },
  ]);
});

test("mergeTaskIntoBoard: a status change (move) relocates the task into its new column in priority order", () => {
  const b = board([
    { status: "backlog", tasks: [summary({ id: "QA-1", status: "backlog", priority: 100 })] },
    { status: "in_progress", tasks: [summary({ id: "QA-2", status: "in_progress", priority: 50 })] },
  ]);
  const moved = summary({ id: "QA-1", status: "in_progress", priority: 10 });
  const merged = mergeTaskIntoBoard(b, moved);
  expect(merged.columns).toEqual([
    { status: "in_progress", tasks: [moved, summary({ id: "QA-2", status: "in_progress", priority: 50 })] },
  ]);
});

test("mergeTaskIntoBoard: moving the last task out of a column drops that now-empty column, mirroring getBoard", () => {
  const b = board([
    { status: "backlog", tasks: [summary({ id: "QA-1", status: "backlog", priority: 100 })] },
    { status: "done", tasks: [summary({ id: "QA-9", status: "done", priority: 1 })] },
  ]);
  const moved = summary({ id: "QA-1", status: "done", priority: 5 });
  const merged = mergeTaskIntoBoard(b, moved);
  expect(merged.columns).toEqual([
    { status: "done", tasks: [summary({ id: "QA-9", status: "done", priority: 1 }), moved] },
  ]);
});

test("mergeTaskIntoBoard: moving into a status with no existing column creates it", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1", status: "backlog" })] }]);
  const moved = summary({ id: "QA-1", status: "ready_for_ai", priority: 100 });
  const merged = mergeTaskIntoBoard(b, moved);
  expect(merged.columns).toEqual([{ status: "ready_for_ai", tasks: [moved] }]);
});

test("mergeTaskIntoBoard: a task not previously on the board is simply added to its column", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1", priority: 100 })] }]);
  const created = summary({ id: "QA-2", status: "backlog", priority: 50 });
  const merged = mergeTaskIntoBoard(b, created);
  expect(merged.columns).toEqual([
    { status: "backlog", tasks: [created, summary({ id: "QA-1", priority: 100 })] },
  ]);
});

test("mergeTaskIntoBoard: does not mutate the original board object (safe to call from state)", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1", priority: 100 })] }]);
  const originalColumns = b.columns;
  mergeTaskIntoBoard(b, summary({ id: "QA-1", priority: 100, title: "Changed" }));
  expect(b.columns).toBe(originalColumns);
  expect(b.columns[0].tasks[0].title).toBe("Untitled");
});

// --- L. Task sort (sortTasks) ----------------------------------------------

test("sortTasks: priority sorts ascending (lower number first) with an id tie-break", () => {
  const input = [
    summary({ id: "QA-3", priority: 100 }),
    summary({ id: "QA-1", priority: 50 }),
    summary({ id: "QA-2", priority: 50 }),
  ];
  expect(sortTasks(input, "priority").map((t) => t.id)).toEqual(["QA-1", "QA-2", "QA-3"]);
});

test("sortTasks: updated sorts by updated_at descending (most recent first)", () => {
  const input = [
    summary({ id: "QA-1", updated_at: "2026-01-01T00:00:00Z" }),
    summary({ id: "QA-2", updated_at: "2026-03-01T00:00:00Z" }),
    summary({ id: "QA-3", updated_at: "2026-02-01T00:00:00Z" }),
  ];
  expect(sortTasks(input, "updated").map((t) => t.id)).toEqual(["QA-2", "QA-3", "QA-1"]);
});

test("sortTasks: created sorts by created_at descending", () => {
  const input = [
    summary({ id: "QA-1", created_at: "2026-01-01T00:00:00Z" }),
    summary({ id: "QA-2", created_at: "2026-02-01T00:00:00Z" }),
  ];
  expect(sortTasks(input, "created").map((t) => t.id)).toEqual(["QA-2", "QA-1"]);
});

test("sortTasks: risk sorts high > regulated > medium > low", () => {
  const input = [
    summary({ id: "QA-1", risk: "low" }),
    summary({ id: "QA-2", risk: "high" }),
    summary({ id: "QA-3", risk: "medium" }),
    summary({ id: "QA-4", risk: "regulated" }),
  ];
  expect(sortTasks(input, "risk").map((t) => t.id)).toEqual(["QA-2", "QA-4", "QA-3", "QA-1"]);
});

test("sortTasks: ties break by id ascending (deterministic, stable)", () => {
  const input = [
    summary({ id: "QA-2", risk: "high" }),
    summary({ id: "QA-1", risk: "high" }),
  ];
  expect(sortTasks(input, "risk").map((t) => t.id)).toEqual(["QA-1", "QA-2"]);
});

test("sortTasks: returns a new array and never mutates its input", () => {
  const input = [summary({ id: "QA-2", priority: 200 }), summary({ id: "QA-1", priority: 100 })];
  const originalOrder = input.map((t) => t.id);
  const sorted = sortTasks(input, "priority");
  expect(sorted).not.toBe(input);
  expect(input.map((t) => t.id)).toEqual(originalOrder); // input untouched
  expect(sorted.map((t) => t.id)).toEqual(["QA-1", "QA-2"]);
});

// --- M. Persisted UI prefs parse/merge (parseUiPrefs) ----------------------

const UI_DEFAULTS = () => ({
  collapsedColumns: new Set<string>(["archived"]),
  projectFilter: "",
  sortKey: "priority" as const,
  groupBy: "none" as const,
  collapsedLanes: new Set<string>(),
  hideOldDone: false,
});

test("parseUiPrefs: valid blob round-trips (collapsedColumns coerced to a Set)", () => {
  const raw = JSON.stringify({ collapsedColumns: ["archived", "done"], projectFilter: "aiqa", sortKey: "risk" });
  const prefs = parseUiPrefs(raw, UI_DEFAULTS());
  expect(prefs.collapsedColumns instanceof Set).toBe(true);
  expect(Array.from(prefs.collapsedColumns).sort()).toEqual(["archived", "done"]);
  expect(prefs.projectFilter).toBe("aiqa");
  expect(prefs.sortKey).toBe("risk");
});

test("parseUiPrefs: null raw returns the defaults unchanged", () => {
  const defaults = UI_DEFAULTS();
  expect(parseUiPrefs(null, defaults)).toBe(defaults);
});

test("parseUiPrefs: malformed JSON falls back to defaults", () => {
  const defaults = UI_DEFAULTS();
  expect(parseUiPrefs("{not json", defaults)).toBe(defaults);
});

test("parseUiPrefs: an unknown sortKey falls back to the default sortKey", () => {
  const prefs = parseUiPrefs(JSON.stringify({ sortKey: "bogus" }), UI_DEFAULTS());
  expect(prefs.sortKey).toBe("priority");
});

test("parseUiPrefs: missing/wrong-typed fields fall back per-field", () => {
  const prefs = parseUiPrefs(JSON.stringify({ collapsedColumns: "nope", projectFilter: 42 }), UI_DEFAULTS());
  expect(Array.from(prefs.collapsedColumns)).toEqual(["archived"]); // default Set preserved
  expect(prefs.projectFilter).toBe(""); // default preserved
});

test("parseUiPrefs: groupBy round-trips and an invalid value falls back to 'none'", () => {
  expect(parseUiPrefs(JSON.stringify({ groupBy: "epic" }), UI_DEFAULTS()).groupBy).toBe("epic");
  expect(parseUiPrefs(JSON.stringify({ groupBy: "bogus" }), UI_DEFAULTS()).groupBy).toBe("none");
  expect(parseUiPrefs(JSON.stringify({}), UI_DEFAULTS()).groupBy).toBe("none"); // missing -> default
});

test("parseUiPrefs: hideOldDone round-trips and missing/invalid falls back to false", () => {
  expect(parseUiPrefs(JSON.stringify({ hideOldDone: true }), UI_DEFAULTS()).hideOldDone).toBe(true);
  expect(parseUiPrefs(JSON.stringify({ hideOldDone: "yes" }), UI_DEFAULTS()).hideOldDone).toBe(false); // wrong type -> default
  expect(parseUiPrefs(JSON.stringify({}), UI_DEFAULTS()).hideOldDone).toBe(false); // missing -> default
});

// --- N. Hide-old-done filter (isStaleDone / filterHiddenDone) --------------

const NOW = Date.parse("2026-07-23T00:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();

test("isStaleDone: a done task older than the threshold is stale", () => {
  expect(isStaleDone({ status: "done", updated_at: daysAgo(20) }, NOW)).toBe(true);
});

test("isStaleDone: a recently-done task is not stale", () => {
  expect(isStaleDone({ status: "done", updated_at: daysAgo(3) }, NOW)).toBe(false);
});

test("isStaleDone: a non-done task is never stale regardless of age", () => {
  expect(isStaleDone({ status: "backlog", updated_at: daysAgo(100) }, NOW)).toBe(false);
});

test("isStaleDone: an unparseable updated_at is treated as not stale", () => {
  expect(isStaleDone({ status: "done", updated_at: "not-a-date" }, NOW)).toBe(false);
});

test("filterHiddenDone: flag off returns the input unchanged", () => {
  const tasks = [summary({ id: "QA-1", status: "done", updated_at: daysAgo(99) })];
  expect(filterHiddenDone(tasks, false, NOW)).toBe(tasks); // same reference
});

test("filterHiddenDone: flag on drops only stale-done, keeps recent-done and non-done", () => {
  const tasks = [
    summary({ id: "QA-STALE", status: "done", updated_at: daysAgo(30) }),
    summary({ id: "QA-RECENT", status: "done", updated_at: daysAgo(2) }),
    summary({ id: "QA-OPEN", status: "in_progress", updated_at: daysAgo(200) }),
  ];
  const kept = filterHiddenDone(tasks, true, NOW).map((t) => t.id);
  expect(kept).toEqual(["QA-RECENT", "QA-OPEN"]);
});

test("filterHiddenDone: does not mutate its input", () => {
  const tasks = [summary({ id: "QA-1", status: "done", updated_at: daysAgo(30) })];
  const before = tasks.slice();
  filterHiddenDone(tasks, true, NOW);
  expect(tasks).toEqual(before);
  expect(tasks.length).toBe(1);
});

// --- O. Epic swimlane grouping (groupIntoLanes) ----------------------------

test("groupIntoLanes: an epic with children across multiple statuses yields one lane with children in the right cells and correct progress", () => {
  const tasks = [
    summary({ id: "QA-1", role: "epic", title: "Auth epic", priority: 10 }),
    summary({ id: "QA-2", parent_id: "QA-1", status: "in_progress" }),
    summary({ id: "QA-3", parent_id: "QA-1", status: "done" }),
    summary({ id: "QA-4", parent_id: "QA-1", status: "done" }),
  ];
  const lanes = groupIntoLanes(tasks, "priority");
  expect(lanes).toHaveLength(1);
  const lane = lanes[0];
  expect(lane.id).toBe("QA-1");
  expect(lane.title).toBe("Auth epic");
  expect(lane.epic?.id).toBe("QA-1");
  // The epic itself is a header, never placed as a card in a cell.
  expect(Object.values(lane.cellsByStatus).flat().map((t) => t.id)).not.toContain("QA-1");
  expect(lane.cellsByStatus["in_progress"].map((t) => t.id)).toEqual(["QA-2"]);
  expect(lane.cellsByStatus["done"].map((t) => t.id)).toEqual(["QA-3", "QA-4"]);
  expect(lane.progress).toEqual({ done: 2, total: 3, pct: 67 });
});

test("groupIntoLanes: an unparented non-epic task lands in the '__none__' lane, ordered last", () => {
  const tasks = [
    summary({ id: "QA-9", status: "backlog" }), // no parent, no epic
    summary({ id: "QA-1", role: "epic", priority: 5 }),
    summary({ id: "QA-2", parent_id: "QA-1", status: "backlog" }),
  ];
  const lanes = groupIntoLanes(tasks, "priority");
  expect(lanes.map((l) => l.id)).toEqual(["QA-1", "__none__"]);
  const none = lanes[lanes.length - 1];
  expect(none.id).toBe("__none__");
  expect(none.title).toBe("No epic");
  expect(none.epic).toBeNull();
  expect(none.cellsByStatus["backlog"].map((t) => t.id)).toEqual(["QA-9"]);
});

test("groupIntoLanes: a child whose parent is not in view gets a lane keyed by the parent id, epic null, title = parent id", () => {
  const tasks = [summary({ id: "QA-2", parent_id: "QA-1", status: "backlog" })];
  const lanes = groupIntoLanes(tasks, "priority");
  expect(lanes).toHaveLength(1);
  expect(lanes[0].id).toBe("QA-1");
  expect(lanes[0].epic).toBeNull();
  expect(lanes[0].title).toBe("QA-1");
  expect(lanes[0].cellsByStatus["backlog"].map((t) => t.id)).toEqual(["QA-2"]);
});

test("groupIntoLanes: an epic with no children has progress null", () => {
  const lanes = groupIntoLanes([summary({ id: "QA-1", role: "epic" })], "priority");
  expect(lanes).toHaveLength(1);
  expect(lanes[0].progress).toBeNull();
  expect(Object.keys(lanes[0].cellsByStatus)).toHaveLength(0);
});

test("groupIntoLanes: sort within a cell respects the sortKey", () => {
  const tasks = [
    summary({ id: "QA-1", role: "epic" }),
    summary({ id: "QA-2", parent_id: "QA-1", status: "backlog", priority: 300 }),
    summary({ id: "QA-3", parent_id: "QA-1", status: "backlog", priority: 100 }),
    summary({ id: "QA-4", parent_id: "QA-1", status: "backlog", priority: 200 }),
  ];
  const byPriority = groupIntoLanes(tasks, "priority")[0].cellsByStatus["backlog"].map((t) => t.id);
  expect(byPriority).toEqual(["QA-3", "QA-4", "QA-2"]);
});

test("groupIntoLanes: epic lanes order by epic priority ascending then id, '__none__' always last", () => {
  const tasks = [
    summary({ id: "QA-B", role: "epic", priority: 50 }),
    summary({ id: "QA-A", role: "epic", priority: 50 }), // tie -> id ascending
    summary({ id: "QA-C", role: "epic", priority: 10 }),
    summary({ id: "QA-Z", status: "backlog" }), // unparented -> __none__
  ];
  expect(groupIntoLanes(tasks, "priority").map((l) => l.id)).toEqual(["QA-C", "QA-A", "QA-B", "__none__"]);
});

test("groupIntoLanes: does not mutate its input", () => {
  const tasks = [
    summary({ id: "QA-1", role: "epic" }),
    summary({ id: "QA-3", parent_id: "QA-1", status: "backlog", priority: 300 }),
    summary({ id: "QA-2", parent_id: "QA-1", status: "backlog", priority: 100 }),
  ];
  const snapshot = tasks.map((t) => t.id);
  groupIntoLanes(tasks, "priority");
  expect(tasks.map((t) => t.id)).toEqual(snapshot); // order untouched
  expect(tasks).toHaveLength(3);
});

// --- N. Live-poll change detection (boardChanged) --------------------------

test("boardChanged: an identical board is not a change", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1" })] }]);
  const same = board([{ status: "backlog", tasks: [summary({ id: "QA-1" })] }]);
  expect(boardChanged(b, same)).toBe(false);
});

test("boardChanged: a changed task field is a change", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1", title: "Old" })] }]);
  const changed = board([{ status: "backlog", tasks: [summary({ id: "QA-1", title: "New" })] }]);
  expect(boardChanged(b, changed)).toBe(true);
});

test("boardChanged: an added task is a change", () => {
  const b = board([{ status: "backlog", tasks: [summary({ id: "QA-1" })] }]);
  const changed = board([{ status: "backlog", tasks: [summary({ id: "QA-1" }), summary({ id: "QA-2" })] }]);
  expect(boardChanged(b, changed)).toBe(true);
});

test("boardChanged: null handling (both null unchanged; one null is a change)", () => {
  expect(boardChanged(null, null)).toBe(false);
  expect(boardChanged(null, board([]))).toBe(true);
  expect(boardChanged(board([]), null)).toBe(true);
});

// --- allBoardTasks: memoized by state.board's own reference (PERF-12) -----------------------
//
// filterPaletteItems (views/palette.ts) caches its lowercased search index by the identity of the
// `tasks` array it's given. allBoardTasks() used to return a brand-new flatMap()'d array on every
// call, which defeated that cache every single keystroke -- this locks in that it now returns the
// SAME array reference across calls as long as state.board itself hasn't been reassigned.

test("allBoardTasks: returns the same array reference across calls while state.board is unchanged", () => {
  state.board = board([{ status: "backlog", tasks: [summary({ id: "QA-1" })] }]);
  const first = allBoardTasks();
  const second = allBoardTasks();
  expect(second).toBe(first);
});

test("allBoardTasks: returns a new array reference once state.board is reassigned", () => {
  state.board = board([{ status: "backlog", tasks: [summary({ id: "QA-1" })] }]);
  const before = allBoardTasks();
  state.board = board([{ status: "backlog", tasks: [summary({ id: "QA-2" })] }]);
  const after = allBoardTasks();
  expect(after).not.toBe(before);
});

// --- J. Stale parent childProgress after a child mutation (applyMutationEffects) -------------

// PERF-03 review finding: doDone/doMove (and the drag/drop done/move paths) mutate a task that may
// have a parent whose board card shows a childProgress ("N of M done") count derived from every
// child's status. The single-task merge in applyMutationEffects must therefore also refetch and
// merge the parent's own summary — not just the mutated child's — or the parent's card goes stale
// until an unrelated action forces a full render().

function detail(t: TaskSummary): TaskDetail {
  return { data: t, body: "", title: t.title, evidence: [], regressions: [], parent: null, children: [] };
}

test("applyMutationEffects: marking a child task done also refetches and merges the parent's childProgress, so the parent's board card doesn't go stale", async () => {
  const parentBefore = summary({ id: "QA-1", role: "epic", childProgress: { done: 0, total: 2 } });
  const childBefore = summary({ id: "QA-2", parent_id: "QA-1", status: "in_progress", priority: 50 });
  state.board = board([
    { status: "backlog", tasks: [parentBefore] },
    { status: "in_progress", tasks: [childBefore] },
  ]);
  state.view = "board";
  state.openTaskId = null;
  state.openTask = null;
  state.searchResults = null;

  const childAfter = summary({ id: "QA-2", parent_id: "QA-1", status: "done", priority: 50 });
  const parentAfter = summary({ id: "QA-1", role: "epic", childProgress: { done: 1, total: 2 } });

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = (url: string) => {
    if (url === "/api/tasks/QA-2") {
      return Promise.resolve(new Response(JSON.stringify(detail(childAfter)), { status: 200 }));
    }
    if (url === "/api/tasks/QA-1") {
      return Promise.resolve(new Response(JSON.stringify(detail(parentAfter)), { status: 200 }));
    }
    return Promise.reject(new Error(`unexpected fetch in test: ${url}`));
  };

  try {
    const parentId = await applyMutationEffects("QA-2");
    expect(parentId).toBe("QA-1");
    const tasks = state.board!.columns.flatMap((c) => c.tasks);
    expect(tasks.find((t) => t.id === "QA-1")?.childProgress).toEqual({ done: 1, total: 2 });
    expect(tasks.find((t) => t.id === "QA-2")?.status).toBe("done");
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
});

test("applyMutationEffects: a mutated task with no parent returns null and only merges itself", async () => {
  const taskBefore = summary({ id: "QA-3", parent_id: null, status: "in_progress", priority: 50 });
  state.board = board([{ status: "in_progress", tasks: [taskBefore] }]);
  state.view = "board";
  state.openTaskId = null;
  state.openTask = null;
  state.searchResults = null;

  const taskAfter = summary({ id: "QA-3", parent_id: null, status: "done", priority: 50 });

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = (url: string) => {
    if (url === "/api/tasks/QA-3") {
      return Promise.resolve(new Response(JSON.stringify(detail(taskAfter)), { status: 200 }));
    }
    return Promise.reject(new Error(`unexpected fetch in test: ${url}`));
  };

  try {
    const parentId = await applyMutationEffects("QA-3");
    expect(parentId).toBeNull();
    const tasks = state.board!.columns.flatMap((c) => c.tasks);
    expect(tasks.find((t) => t.id === "QA-3")?.status).toBe("done");
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
});

// --- K. Real server response shape: title/childProgress are NOT inside `data` ---------------
//
// The real `GET /api/tasks/:id` (src/server/api.ts getTask) returns `{ data, body, title, ... }`
// where `data` is the raw core TaskData (no `title`, no `childProgress` key at all) and `title` is
// a sibling field. applyMutationEffects used to merge `task.data` straight into the board, so the
// merged card's `title` was `undefined` -> escapeHtml threw on the very next render. This test
// builds a TaskDetail whose `data` is missing both fields (matching the real wire shape, not the
// idealized `detail()` helper above) and asserts the merged board card still has a real title, and
// that a previously-known childProgress isn't wiped out by a fetch that can't report it.
function realServerDetail(data: Record<string, unknown>, title: string): TaskDetail {
  return { data: data as unknown as TaskSummary, body: "", title, evidence: [], regressions: [], parent: null, children: [] };
}

test("applyMutationEffects: merges the sibling `title` into the board card even when task.data has no title field", async () => {
  const before = summary({ id: "QA-9", title: "Old title", status: "in_progress" });
  state.board = board([{ status: "in_progress", tasks: [before] }]);
  state.view = "board";
  state.openTaskId = null;
  state.openTask = null;
  state.searchResults = null;

  const { title: _t, childProgress: _cp, ...rawDataNoTitle } = summary({ id: "QA-9", status: "done" });

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = (url: string) => {
    if (url === "/api/tasks/QA-9") {
      return Promise.resolve(new Response(JSON.stringify(realServerDetail(rawDataNoTitle, "New title")), { status: 200 }));
    }
    return Promise.reject(new Error(`unexpected fetch in test: ${url}`));
  };

  try {
    await applyMutationEffects("QA-9");
    const merged = state.board!.columns.flatMap((c) => c.tasks).find((t) => t.id === "QA-9");
    expect(merged?.title).toBe("New title");
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
});

test("applyMutationEffects: preserves the board's previous childProgress for a task when the refetched task carries none", async () => {
  const before = summary({ id: "QA-10", role: "epic", childProgress: { done: 1, total: 3 } });
  state.board = board([{ status: "in_progress", tasks: [before] }]);
  state.view = "board";
  state.openTaskId = null;
  state.openTask = null;
  state.searchResults = null;

  const { title: _t, childProgress: _cp, ...rawDataNoProgress } = summary({ id: "QA-10", role: "epic", status: "done" });

  const originalFetch = globalThis.fetch;
  (globalThis as any).fetch = (url: string) => {
    if (url === "/api/tasks/QA-10") {
      return Promise.resolve(new Response(JSON.stringify(realServerDetail(rawDataNoProgress, "Epic")), { status: 200 }));
    }
    return Promise.reject(new Error(`unexpected fetch in test: ${url}`));
  };

  try {
    await applyMutationEffects("QA-10");
    const merged = state.board!.columns.flatMap((c) => c.tasks).find((t) => t.id === "QA-10");
    expect(merged?.childProgress).toEqual({ done: 1, total: 3 });
  } finally {
    (globalThis as any).fetch = originalFetch;
  }
});

// --- New-task Type -> {type, role} mapping (resolveNewTaskType) ------------

test('resolveNewTaskType: "epic" maps to a feature task carrying role "epic"', () => {
  expect(resolveNewTaskType("epic")).toEqual({ type: "feature", role: "epic" });
});

test("resolveNewTaskType: plain task types map to themselves with no role", () => {
  expect(resolveNewTaskType("bug")).toEqual({ type: "bug" });
  expect(resolveNewTaskType("feature")).toEqual({ type: "feature" });
  expect(resolveNewTaskType("regression")).toEqual({ type: "regression" });
});

test("renderNewTask: Type dropdown offers an epic option", () => {
  const html = renderNewTask(
    { type: "bug", project: "", title: "", description: "", risk: "medium", regressionRequired: false },
    null,
    false,
    []
  );
  expect(html).toContain('<option value="epic"');
});

test("renderNewTask: Project field is a select of existing projects plus a New project option", () => {
  const html = renderNewTask(
    { type: "bug", project: "", title: "", description: "", risk: "medium", regressionRequired: false },
    null,
    false,
    ["alpha", "beta"]
  );
  expect(html).toContain('<select data-role="new-task-project">');
  expect(html).toContain('<option value="alpha">alpha</option>');
  expect(html).toContain('<option value="__new__"');
});


// --- New-task Type dropdown widened to all 11 kinds (renderNewTask) --------

test("renderNewTask: Type dropdown offers an <option> for every TASK_KINDS entry, derived from the source of truth so it can't drift", () => {
  const html = renderNewTask(
    { type: "bug", project: "", title: "", description: "", risk: "medium", regressionRequired: false },
    null,
    false,
    []
  );
  for (const kind of TASK_KINDS) {
    expect(html).toContain(`<option value="${kind}"`);
  }
});

// --- Task B: aria-live announcements ----------------------------------------

test("announce: sets the persistent live region's textContent", () => {
  announce("QA-0001 moved to In progress");
  expect(liveRegion.textContent).toBe("QA-0001 moved to In progress");
});

test("bannerAnnouncement: a banner appearing (from null) announces its text", () => {
  expect(bannerAnnouncement(null, { kind: "error", text: "Something failed" })).toBe("Something failed");
});

test("bannerAnnouncement: a banner clearing (to null) announces nothing", () => {
  expect(bannerAnnouncement({ kind: "notice", text: "Saved" }, null)).toBeNull();
});

test("bannerAnnouncement: re-setting the exact same banner (same kind+text) on a re-render announces nothing", () => {
  expect(bannerAnnouncement({ kind: "notice", text: "Saved" }, { kind: "notice", text: "Saved" })).toBeNull();
});

test("bannerAnnouncement: a banner's text changing (even with the same kind) announces the new text", () => {
  expect(bannerAnnouncement({ kind: "error", text: "first" }, { kind: "error", text: "second" })).toBe("second");
});

test("bannerAnnouncement: no banner staying no banner announces nothing", () => {
  expect(bannerAnnouncement(null, null)).toBeNull();
});

test("dropAnnouncementText: a successful drop onto 'done' announces the task was marked done", () => {
  expect(dropAnnouncementText({ kind: "done", id: "QA-0042" })).toBe("QA-0042 marked done");
});

test("dropAnnouncementText: a successful move announces the human-readable status label, not the raw status", () => {
  expect(dropAnnouncementText({ kind: "move", id: "QA-0042", status: "ready_for_manual_test" })).toBe(
    "QA-0042 moved to Ready for manual test"
  );
});

// --- Task C: landmarks -------------------------------------------------------

test("render: wraps the view body in a <main> landmark", () => {
  state.view = "board";
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: [] };
  render();
  expect(root.innerHTML).toMatch(/<main[^>]*>[\s\S]*<\/main>/);
});

// --- The sidebar holds the project filter in every view; the board holds its own controls ---

test("render: board view shows sort/group/hide-done controls", () => {
  state.view = "board";
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: ["aiqa"] };
  render();
  expect(root.innerHTML).toContain('data-role="sort-filter"');
  expect(root.innerHTML).toContain('data-role="group-filter"');
  expect(root.innerHTML).toContain('data-action="toggle-hide-done"');
  expect(root.innerHTML).toContain('data-role="project-filter"');
});

test("render: stats view hides sort/group/hide-done", () => {
  state.view = "stats";
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: ["aiqa"] };
  render();
  expect(root.innerHTML).not.toContain('data-role="sort-filter"');
  expect(root.innerHTML).not.toContain('data-role="group-filter"');
  expect(root.innerHTML).not.toContain('data-action="toggle-hide-done"');
});

test("render: projects view hides sort/group/hide-done", () => {
  state.view = "projects";
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: ["aiqa"] };
  render();
  expect(root.innerHTML).not.toContain('data-role="sort-filter"');
  expect(root.innerHTML).not.toContain('data-role="group-filter"');
  expect(root.innerHTML).not.toContain('data-action="toggle-hide-done"');
});

test("render: search view keeps the project filter (the search reads it) but hides sort/group/hide-done", () => {
  state.view = "search";
  state.searchResults = [];
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: ["aiqa"] };
  render();
  expect(root.innerHTML).toContain('data-role="project-filter"');
  expect(root.innerHTML).not.toContain('data-role="sort-filter"');
  expect(root.innerHTML).not.toContain('data-role="group-filter"');
  expect(root.innerHTML).not.toContain('data-action="toggle-hide-done"');
});

test("render: the sidebar links every view and marks the current one", () => {
  state.view = "board";
  state.board = { statuses: [], columns: [], auditEnabled: false, projects: [] };
  render();
  for (const view of ["inbox", "activity", "backlog", "board", "papercuts", "projects", "stats"]) {
    expect(root.innerHTML).toContain(`data-action="nav" data-view="${view}"`);
  }
  expect(root.innerHTML).toContain(`data-view="board" title="Board (g b)" aria-current="page"`);
  expect(root.innerHTML).toContain(`aria-label="Keyboard shortcuts"`);
});

test("render: the inbox shows the list and the hint to select a task while none is open", () => {
  state.view = "inbox";
  state.openTaskId = null;
  state.openTask = null;
  state.banner = null;
  state.board = board([{ status: "ready_for_manual_test", tasks: [summary({ id: "QA-7", status: "ready_for_manual_test", title: "Check the login" })] }]);
  render();
  expect(root.innerHTML).toContain("<h1>Inbox</h1>");
  expect(root.innerHTML).toContain("Check the login");
  expect(root.innerHTML).toContain("Select a task to see it here.");
  expect(root.innerHTML).not.toContain('class="scrim"');
});

test("runMutation: a second mutation while one runs is not sent", async () => {
  let release!: () => void;
  const first = runMutation(null, () => new Promise((resolve) => { release = () => resolve({ ok: true }); }));
  let secondRan = false;
  await runMutation(null, async () => { secondRan = true; return { ok: true }; });
  expect(secondRan).toBe(false);
  release();
  await first;
  expect(state.busy).toBe(false);
});
