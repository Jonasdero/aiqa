import { test, expect } from "bun:test";
import { STATUSES, isValidStatus } from "../src/core/status";

test("STATUSES contains the full lifecycle in order", () => {
  expect(STATUSES).toEqual([
    "backlog",
    "ready_for_ai",
    "in_progress",
    "ready_for_manual_test",
    "manual_test_failed",
    "needs_regression",
    "ready_for_final_review",
    "done",
    "verifying",
    "rolled_back",
    "blocked",
    "archived",
  ]);
});

test("isValidStatus accepts known statuses", () => {
  expect(isValidStatus("backlog")).toBe(true);
  expect(isValidStatus("done")).toBe(true);
});

test("isValidStatus rejects unknown statuses", () => {
  expect(isValidStatus("in-progress")).toBe(false);
  expect(isValidStatus("")).toBe(false);
});
