import { test, expect } from "bun:test";
import type { LedgerEvent, TaskSummary } from "../../../src/server/ui/api";
import { activityItems, parseSeenMarker, renderActivity } from "../../../src/server/ui/views/activity";

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "QA-0001", type: "feature", project: "shop", status: "backlog", risk: "medium", priority: 1,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "no", created_at: "2026-06-01T08:00:00.000Z", updated_at: "2026-06-01T08:00:00.000Z",
    title: "Sample task", parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

let nextId = 100;
function ev(command: string, taskId: string | null, detail: Record<string, unknown> = {}, at = "2026-06-10T09:30:00.000Z"): LedgerEvent {
  return { id: nextId--, at, command, taskId, detail, actor: "local" };
}

const TASKS = [task({ id: "S-1", title: "Cart total" }), task({ id: "S-2", title: "Checkout <form>" }), task({ id: "A-1", project: "api", title: "Rate limit" })];

test("activityItems: a hand-over to the human is marked as needing the user", () => {
  const items = activityItems(
    [ev("move", "S-1", { to: "ready_for_manual_test" }), ev("move", "S-1", { to: "ready_for_final_review" }), ev("move", "S-1", { to: "blocked" }), ev("move", "S-1", { to: "in_progress" })],
    TASKS,
    "",
  );
  expect(items.map((i) => i.category)).toEqual(["you", "you", "you", "other"]);
  expect(items.map((i) => i.tone)).toEqual(["you", "you", "bad", "plain"]);
  expect(items[0].what).toContain("ready for your test");
  expect(items[0].what).toContain(`data-action="open-task" data-id="S-1"`);
});

test("activityItems: a verdict carries its note, and task text is escaped", () => {
  const items = activityItems([ev("fail", "S-2", { note: "  total is wrong  " }), ev("pass", "S-2", {}), ev("comment", "S-2")], TASKS, "");
  expect(items[0]).toMatchObject({ tone: "bad", quote: "total is wrong", project: "shop" });
  expect(items[0].what).toContain("Checkout &lt;form&gt;");
  expect(items[0].what).not.toContain("<form>");
  expect(items[1]).toMatchObject({ tone: "ok", quote: "" });
  expect(items[2].category).toBe("comments");
});

test("activityItems: events that say nothing to a person and events without a task are left out", () => {
  const items = activityItems([ev("check", "S-1"), ev("attempt", "S-1"), ev("papercut-add", null), ev("move", "S-1", {})], TASKS, "");
  expect(items).toEqual([]);
});

test("activityItems: tasks created one after the other in one project read as one line", () => {
  const items = activityItems([ev("new", "S-1"), ev("new", "S-2"), ev("new", "A-1"), ev("comment", "S-1"), ev("new", "S-1")], TASKS, "");
  expect(items.map((i) => i.category)).toEqual(["new", "new", "comments", "new"]);
  expect(items[0].what).toBe("2 new tasks in <b>shop</b>");
  expect(items[0].quote).toBe("Cart total · Checkout <form>");
  expect(items[0].taskId).toBe(null);
  expect(items[1].what).toContain("New task");
  expect(items[1].taskId).toBe("A-1");
  expect(items[3].taskId).toBe("S-1");
});

test("activityItems: a project filter drops the events of other projects, also for a task that left the board", () => {
  const events = [ev("comment", "S-1"), ev("comment", "A-1"), ev("new", "GONE-1", { project: "api" }), ev("new", "GONE-2", { project: "shop" })];
  expect(activityItems(events, TASKS, "api").map((i) => i.taskId)).toEqual(["A-1", "GONE-1"]);
  expect(activityItems(events, TASKS, "").length).toBe(4);
});

test("parseSeenMarker: accepts only a stored marker with an id and a time", () => {
  expect(parseSeenMarker(null)).toBe(null);
  expect(parseSeenMarker("")).toBe(null);
  expect(parseSeenMarker("{not json")).toBe(null);
  expect(parseSeenMarker("null")).toBe(null);
  expect(parseSeenMarker(`{"id":"7","at":"x"}`)).toBe(null);
  expect(parseSeenMarker(`{"id":7}`)).toBe(null);
  // A number too large for JSON parses to Infinity, and each event would count as seen.
  expect(parseSeenMarker(`{"id":1e309,"at":"x"}`)).toBe(null);
  expect(parseSeenMarker(`{"id":7,"at":"2026-06-10T09:00:00.000Z","extra":1}`)).toEqual({ id: 7, at: "2026-06-10T09:00:00.000Z" });
});

test("renderActivity: draws the line between new and seen events one time, and none when nothing is new", () => {
  const items = activityItems([ev("comment", "S-1"), ev("comment", "S-1"), ev("comment", "S-1")], TASKS, "");
  const now = new Date("2026-06-10T12:00:00.000Z");
  const seenMiddle = renderActivity({ items, filter: "all", seen: { id: items[1].eventId, at: "2026-06-10T09:00:00.000Z" }, now });
  expect(seenMiddle.match(/class="since"/g)?.length).toBe(1);
  expect(seenMiddle.indexOf(`class="since"`)).toBeGreaterThan(seenMiddle.indexOf(`class="ev"`));
  const seenAll = renderActivity({ items, filter: "all", seen: { id: items[0].eventId, at: "2026-06-10T09:00:00.000Z" }, now });
  expect(seenAll).not.toContain(`class="since"`);
  // Each shown event is new: the line closes the list.
  const seenNone = renderActivity({ items, filter: "all", seen: { id: items[2].eventId - 1, at: "2026-06-10T09:00:00.000Z" }, now });
  expect(seenNone.match(/class="since"/g)?.length).toBe(1);
  expect(seenNone.indexOf(`class="since"`)).toBeGreaterThan(seenNone.lastIndexOf(`class="ev"`));
});

test("renderActivity: a filter keeps its category only, and says so when nothing matches", () => {
  const items = activityItems([ev("comment", "S-1"), ev("move", "S-1", { to: "blocked" })], TASKS, "");
  const now = new Date("2026-06-10T12:00:00.000Z");
  const html = renderActivity({ items, filter: "comments", seen: null, now });
  expect(html.match(/class="ev"/g)?.length).toBe(1);
  expect(html).toContain(`data-filter="comments" aria-pressed="true"`);
  expect(renderActivity({ items, filter: "new", seen: null, now })).not.toContain(`class="ev"`);
  expect(renderActivity({ items: null, filter: "all", seen: null, now })).toContain(`aria-busy="true"`);
});
