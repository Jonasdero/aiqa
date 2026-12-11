import { test, expect } from "bun:test";
import { applyReorder, renumberByOrder, validateApplyOrder } from "../src/core/reorder";
import type { TaskData } from "../src/core/task";

function fixture(id: string, priority: number): TaskData {
  return {
    id,
    type: "bug",
    project: "photon",
    status: "ready_for_ai",
    risk: "medium",
    priority,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  };
}

test("applyReorder moves a task forward, shifting the rest back", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20), fixture("QA-0003", 30)];
  const result = applyReorder(tasks, 0, 2);
  expect(result.map((t) => t.id)).toEqual(["QA-0002", "QA-0003", "QA-0001"]);
});

test("applyReorder moves a task backward, shifting the rest forward", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20), fixture("QA-0003", 30)];
  const result = applyReorder(tasks, 2, 0);
  expect(result.map((t) => t.id)).toEqual(["QA-0003", "QA-0001", "QA-0002"]);
});

test("applyReorder is a no-op when fromIndex equals toIndex", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20)];
  const result = applyReorder(tasks, 1, 1);
  expect(result).toEqual(tasks);
});

test("applyReorder does not mutate the input array", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20)];
  const original = [...tasks];
  applyReorder(tasks, 0, 1);
  expect(tasks).toEqual(original);
});

test("renumberByOrder assigns sequential priority values with gaps, following array order", () => {
  const tasks = [fixture("QA-0003", 999), fixture("QA-0001", 1), fixture("QA-0002", 500)];
  const result = renumberByOrder(tasks);
  expect(result.map((t) => t.priority)).toEqual([10, 20, 30]);
  expect(result.map((t) => t.id)).toEqual(["QA-0003", "QA-0001", "QA-0002"]);
});

test("renumberByOrder does not mutate the input array", () => {
  const tasks = [fixture("QA-0001", 999)];
  renumberByOrder(tasks);
  expect(tasks[0].priority).toBe(999);
});

test("validateApplyOrder accepts any full permutation of the candidate ids", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20), fixture("QA-0003", 30)];
  expect(() => validateApplyOrder(tasks, ["QA-0003", "QA-0001", "QA-0002"])).not.toThrow();
});

test("validateApplyOrder throws on an empty list", () => {
  const tasks = [fixture("QA-0001", 10)];
  expect(() => validateApplyOrder(tasks, [])).toThrow("--apply requires at least one task id");
});

test("validateApplyOrder throws naming duplicate ids", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20)];
  expect(() => validateApplyOrder(tasks, ["QA-0001", "QA-0002", "QA-0001"])).toThrow(
    "--apply list has duplicate task ids: QA-0001"
  );
});

test("validateApplyOrder throws naming ids outside the current scope", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20)];
  expect(() => validateApplyOrder(tasks, ["QA-0001", "QA-0002", "QA-9999"])).toThrow(
    "--apply list has ids outside the current scope: QA-9999"
  );
});

test("validateApplyOrder throws naming ids missing from the list", () => {
  const tasks = [fixture("QA-0001", 10), fixture("QA-0002", 20)];
  expect(() => validateApplyOrder(tasks, ["QA-0001"])).toThrow(
    "--apply list is missing task ids currently in scope: QA-0002"
  );
});
