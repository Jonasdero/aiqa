import { test, expect } from "bun:test";
import { validateParentAssignment, type HierarchyTaskRef } from "../../src/core/hierarchy";

function task(id: string, opts: Partial<HierarchyTaskRef> = {}): HierarchyTaskRef {
  return { id, ...opts };
}

test("validateParentAssignment rejects self-reference", () => {
  const tasks = [task("QA-0001", { role: "epic" })];
  expect(() => validateParentAssignment("QA-0001", "QA-0001", tasks)).toThrow(
    "QA-0001 cannot be its own parent"
  );
});

test("validateParentAssignment rejects a missing parent", () => {
  const tasks = [task("QA-0002")];
  expect(() => validateParentAssignment("QA-0002", "QA-9999", tasks)).toThrow(
    "Parent task QA-9999 does not exist"
  );
});

test("validateParentAssignment rejects a non-epic parent", () => {
  const tasks = [task("QA-0001", { role: "bug" }), task("QA-0002")];
  expect(() => validateParentAssignment("QA-0002", "QA-0001", tasks)).toThrow(
    'Parent task QA-0001 must have role "epic" (found bug)'
  );
});

test("validateParentAssignment rejects an epic being assigned a parent", () => {
  const tasks = [task("QA-0001", { role: "epic" }), task("QA-0002", { role: "epic" })];
  expect(() => validateParentAssignment("QA-0002", "QA-0001", tasks)).toThrow(
    "QA-0002 is an epic and cannot be assigned a parent"
  );
});

test("validateParentAssignment rejects a child that already has children of its own", () => {
  const tasks = [
    task("QA-0001", { role: "epic" }),
    task("QA-0002", { parent_id: null }),
    task("QA-0003", { parent_id: "QA-0002" }),
  ];
  expect(() => validateParentAssignment("QA-0002", "QA-0001", tasks)).toThrow(
    "QA-0002 already has children and cannot itself be assigned a parent"
  );
});

test("validateParentAssignment accepts a valid assignment", () => {
  const tasks = [task("QA-0001", { role: "epic" }), task("QA-0002")];
  expect(() => validateParentAssignment("QA-0002", "QA-0001", tasks)).not.toThrow();
});

test("validateParentAssignment is a no-op when parentId is null", () => {
  const tasks = [task("QA-0002")];
  expect(() => validateParentAssignment("QA-0002", null, tasks)).not.toThrow();
});
