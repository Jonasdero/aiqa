import { test, expect } from "bun:test";
import { wouldCreateCycle, type DependencyEdge } from "../../src/core/dependencies";

test("a task cannot depend on itself", () => {
  expect(wouldCreateCycle("QA-0001", "QA-0001", [])).toBe(true);
});

test("no cycle when the graph is empty", () => {
  expect(wouldCreateCycle("QA-0001", "QA-0002", [])).toBe(false);
});

test("detects a direct two-node cycle", () => {
  const edges: DependencyEdge[] = [{ taskId: "QA-0002", dependsOnId: "QA-0001" }];
  // QA-0002 already depends on QA-0001; adding QA-0001 -> QA-0002 would close the loop.
  expect(wouldCreateCycle("QA-0001", "QA-0002", edges)).toBe(true);
});

test("detects a transitive three-node cycle", () => {
  const edges: DependencyEdge[] = [
    { taskId: "QA-0001", dependsOnId: "QA-0002" },
    { taskId: "QA-0002", dependsOnId: "QA-0003" },
  ];
  // QA-0001 -> QA-0002 -> QA-0003 already exists; QA-0003 -> QA-0001 would close the loop.
  expect(wouldCreateCycle("QA-0003", "QA-0001", edges)).toBe(true);
});

test("does not flag an unrelated edge as a cycle", () => {
  const edges: DependencyEdge[] = [{ taskId: "QA-0001", dependsOnId: "QA-0002" }];
  expect(wouldCreateCycle("QA-0003", "QA-0004", edges)).toBe(false);
});

test("a diamond dependency graph (shared ancestor via two paths) is not a cycle", () => {
  const edges: DependencyEdge[] = [
    { taskId: "QA-0001", dependsOnId: "QA-0002" },
    { taskId: "QA-0001", dependsOnId: "QA-0003" },
    { taskId: "QA-0002", dependsOnId: "QA-0004" },
    { taskId: "QA-0003", dependsOnId: "QA-0004" },
  ];
  expect(wouldCreateCycle("QA-0005", "QA-0001", edges)).toBe(false);
});
