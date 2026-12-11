import { test, expect } from "bun:test";
import type { BoardData, TaskSummary } from "../../../src/server/ui/api";

// PERF/UX finding: render() does `root.innerHTML = ...` on every call, which destroys and rebuilds
// every DOM node -- including each board column's scrollable card list, whose scrollTop a real
// browser resets to 0 the instant its subtree is replaced. The save/restore-by-data-status block
// already existed (main.ts) but was wired ONLY into pollBoard's re-render, so any OTHER render()
// call (sort change, hide-old-done toggle, opening/closing the help overlay, a mutation's fallback
// full render, ...) silently dropped the operator's scroll position. This file builds a small
// stateful fake DOM (richer than main.test.ts's static no-op stub) so render()'s scroll
// preservation can be exercised directly, independent of that fix.

class FakeScrollable {
  scrollTop = 0;
  dataset: { status?: string };
  constructor(status: string) {
    this.dataset = { status };
  }
}

class FakeBoardEl {
  scrollLeft = 0;
}

// The one `#app` root element main.ts queries once at import time and keeps forever. Every
// `innerHTML =` assignment simulates a real full-subtree rebuild: a fresh `.board` element
// (scrollLeft reset to 0) and a fresh set of `.column-cards[data-status]` elements (scrollTop reset
// to 0), one per status this test cares about -- mirroring what renderBoard actually emits (one
// column per core status, regardless of which have tasks).
class FakeRoot {
  statuses: string[];
  board = new FakeBoardEl();
  columns: FakeScrollable[];
  constructor(statuses: string[]) {
    this.statuses = statuses;
    this.columns = statuses.map((s) => new FakeScrollable(s));
  }
  set innerHTML(_: string) {
    this.board = new FakeBoardEl();
    this.columns = this.statuses.map((s) => new FakeScrollable(s));
  }
  get innerHTML() {
    return "";
  }
  querySelector(sel: string): unknown {
    if (sel === ".board") return this.board;
    if (sel === ".epic-board") return null;
    return null;
  }
  querySelectorAll(sel: string): unknown[] {
    if (sel === ".column-cards[data-status]") return this.columns;
    return [];
  }
  addEventListener(): void {}
  removeEventListener(): void {}
}

// See main.test.ts's fakeElement for why this needs setAttribute/dataset/className/appendChild --
// main.ts's Task B aria-live setup calls these at import time on document.createElement's result.
const fakeElement = () => ({
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  setAttribute: () => {},
  appendChild: (child: unknown) => child,
  dataset: {} as Record<string, string>,
  className: "",
  textContent: "",
  set innerHTML(_: string) {},
  get innerHTML() {
    return "";
  },
});

const appRoot = new FakeRoot(["backlog", "in_progress", "done"]);

(globalThis as any).document = {
  querySelector: (sel: string) => (sel === "#app" ? appRoot : fakeElement()),
  addEventListener: () => {},
  removeEventListener: () => {},
  activeElement: null,
  contains: () => false,
  createElement: () => fakeElement(),
  body: fakeElement(),
  hidden: false,
};
(globalThis as any).window = { addEventListener: () => {}, removeEventListener: () => {} };
(globalThis as any).location = { hash: "" };
(globalThis as any).fetch = () => Promise.reject(new Error("network disabled in tests"));

// See poll-visibility.test.ts for why this is built from a non-literal expression: a literal
// string specifier gets statically resolved (and type-checked) by tsc, which would reject the
// `?...` cache-busting suffix as "Cannot find module" even though Bun resolves it fine at runtime.
const mainModuleUrl = "../../../src/server/ui/main" + "?render-scroll-test";
const { render, state } = await import(mainModuleUrl);

function summary(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    id: "QA-0001", type: "bug", project: "photon", status: "backlog", risk: "low", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "", updated_at: "", title: "Untitled",
    parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

function board(columns: { status: string; tasks: TaskSummary[] }[]): BoardData {
  return { statuses: ["backlog", "in_progress", "done"], columns, auditEnabled: false, projects: ["photon"] };
}

test("render: preserves each column's scroll position and the board's horizontal scroll across a full rebuild", () => {
  state.view = "board";
  state.board = board([
    { status: "backlog", tasks: [summary({ id: "QA-1" })] },
    { status: "in_progress", tasks: [summary({ id: "QA-2" })] },
  ]);
  render();

  // Simulate the operator having scrolled: the backlog column deep, and the board itself sideways.
  const backlogCol = appRoot.columns.find((c) => c.dataset.status === "backlog")!;
  backlogCol.scrollTop = 4000;
  appRoot.board.scrollLeft = 250;

  // A second render() -- e.g. the sort dropdown changing -- must not reset either back to 0.
  render();

  const backlogAfter = appRoot.columns.find((c) => c.dataset.status === "backlog")!;
  expect(backlogAfter.scrollTop).toBe(4000);
  expect(appRoot.board.scrollLeft).toBe(250);
});
