import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { showTask, showTaskJson } from "../../src/commands/show";
import { addRelated } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { Database } from "bun:sqlite";

// Stamps a legacy_id directly on the row (same pattern as test/core/legacy-id.test.ts) --
// nothing in the normal write path sets legacy_id itself; it's populated only by the one-off
// backfill, so tests exercising the alias path stamp it directly.
function stampLegacyId(taskId: string, legacyId: string): void {
  const db = getDb();
  try {
    db.query("UPDATE tasks SET legacy_id=$legacy WHERE id=$id").run({ $legacy: legacyId, $id: taskId });
  } finally {
    db.close();
  }
}

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-show-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("returns raw markdown for an existing task", () => {
  const id = runNew("bug", { "no-dup-check": true, project: "photon", title: "Bug A", description: "Show should print raw markdown." });
  const raw = showTask(id);
  expect(raw).toContain("# Bug A");
});

test("throws for a missing task", () => {
  expect(() => showTask("QA-9999")).toThrow("Task not found: QA-9999");
});

test("showTaskJson returns structured data and body for an existing task", () => {
  const id = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Bug A",
    description: "Show --json should expose structured fields.",
    risk: "high",
  });
  const { data, body } = showTaskJson(id);
  expect(data.id).toBe(id);
  expect(data.project).toBe("photon");
  expect(data.status).toBe("backlog");
  expect(data.risk).toBe("high");
  expect(data.priority).toBe(100);
  expect(body).toContain("# Bug A");
  expect(body).toContain("Show --json should expose structured fields.");
});

test("showTaskJson throws for a missing task", () => {
  expect(() => showTaskJson("QA-9999")).toThrow("Task not found: QA-9999");
});

test("showTask on an epic renders a subtasks rollup with child id/title/status", () => {
  const epicId = runNew("feature", { "no-dup-check": true,
    project: "photon",
    title: "Epic A",
    description: "Parent epic.",
    role: "epic",
  });
  const child1 = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Child One",
    description: "First child.",
    parent: epicId,
  });
  const child2 = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Child Two",
    description: "Second child.",
    parent: epicId,
  });

  const raw = showTask(epicId);
  expect(raw).toContain("## Subtasks: 0/2 done");
  expect(raw).toContain(`${child1}: Child One [backlog]`);
  expect(raw).toContain(`${child2}: Child Two [backlog]`);
});

test("showTaskJson on an epic includes a subtasks rollup with done/total and items", () => {
  const epicId = runNew("feature", { "no-dup-check": true,
    project: "photon",
    title: "Epic B",
    description: "Parent epic.",
    role: "epic",
  });
  const childId = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Child",
    description: "A child task.",
    parent: epicId,
  });

  const result = showTaskJson(epicId);
  expect(result.subtasks).toBeDefined();
  expect(result.subtasks!.done).toBe(0);
  expect(result.subtasks!.total).toBe(1);
  expect(result.subtasks!.items).toEqual([{ id: childId, title: "Child", status: "backlog" }]);
});

test("showTaskJson's subtasks rollup fetches all children's bodies in one query, not one per child (PERF)", () => {
  const epicId = runNew("feature", { "no-dup-check": true, project: "photon", title: "Epic C", description: "Parent.", role: "epic" });
  const child1 = runNew("bug", { "no-dup-check": true, project: "photon", title: "Child One", description: "c1.", parent: epicId });
  const child2 = runNew("bug", { "no-dup-check": true, project: "photon", title: "Child Two", description: "c2.", parent: epicId });

  const queries: string[] = [];
  const originalQuery = Database.prototype.query;
  (Database.prototype as unknown as { query: (sql: string) => unknown }).query = function (sql: string) {
    queries.push(sql);
    return originalQuery.call(this, sql);
  };
  let result;
  try {
    result = showTaskJson(epicId);
  } finally {
    Database.prototype.query = originalQuery;
  }

  // Exactly one such SELECT for the root task itself (loadTask(epicId)) -- none per child, which
  // the old loadTask(child.id) loop inside the subtasks .map() would have added two more of.
  const singleIdSelects = queries.filter((q) => /^SELECT \* FROM tasks WHERE id=/.test(q));
  expect(singleIdSelects.length).toBe(1);
  expect(result.subtasks!.items).toEqual([
    { id: child1, title: "Child One", status: "backlog" },
    { id: child2, title: "Child Two", status: "backlog" },
  ]);
});

test("showTask on a child renders a parent link line with id/title/status", () => {
  const epicId = runNew("feature", { "no-dup-check": true,
    project: "photon",
    title: "Epic C",
    description: "Parent epic.",
    role: "epic",
  });
  const childId = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Child C",
    description: "A child task.",
    parent: epicId,
  });

  const raw = showTask(childId);
  expect(raw).toContain("## Parent");
  expect(raw).toContain(`${epicId}: Epic C [backlog]`);
});

test("showTaskJson on a child includes the parent field", () => {
  const epicId = runNew("feature", { "no-dup-check": true,
    project: "photon",
    title: "Epic D",
    description: "Parent epic.",
    role: "epic",
  });
  const childId = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Child D",
    description: "A child task.",
    parent: epicId,
  });

  const { parent } = showTaskJson(childId);
  expect(parent).toEqual({ id: epicId, title: "Epic D", status: "backlog" });
});

test("showTask/showTaskJson omit parent and subtasks fields when not applicable", () => {
  const id = runNew("bug", { "no-dup-check": true,
    project: "photon",
    title: "Standalone",
    description: "No hierarchy here.",
  });

  const raw = showTask(id);
  expect(raw).not.toContain("## Parent");
  expect(raw).not.toContain("## Subtasks");

  const result = showTaskJson(id);
  expect(result.parent).toBeUndefined();
  expect(result.subtasks).toBeUndefined();
});

test("showTaskJson via a legacy alias returns the same related links as the canonical id (B3)", () => {
  const taskA = runNew("bug", { "no-dup-check": true, project: "photon", title: "Task A", description: "Aliased task." });
  const taskB = runNew("bug", { "no-dup-check": true, project: "photon", title: "Task B", description: "Related task." });
  addRelated(taskA, taskB);
  stampLegacyId(taskA, "QA-0042");

  const viaAlias = showTaskJson("QA-0042");
  const viaCanonical = showTaskJson(taskA);

  expect(viaAlias.related).toBeDefined();
  expect(viaAlias.related).toEqual(viaCanonical.related);
  expect(viaAlias.related).toEqual([{ id: taskB, title: "Task B", status: "backlog" }]);
});
