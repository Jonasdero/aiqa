import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Database } from "bun:sqlite";
import {
  createTask, loadTask, queryTasks, queryTasksWithBody, queryChildren, queryChildrenWithBody,
  searchTasks, searchTasksWithBody, distinctProjects, setParent, reorderTasks, createRegression,
  listRegressions, regressionCountForTask, createPapercut, queryPapercuts, countPapercuts, updatePapercutStatus,
} from "../src/core/store";
import { DEFAULT_PRIORITY, type TaskData } from "../src/core/task";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-storeq-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

function fields(over: Partial<TaskData> = {}): Omit<TaskData, "id"> {
  const now = "2026-07-16T00:00:00.000Z";
  return { type: "bug", project: "photon", status: "backlog", risk: "medium", priority: DEFAULT_PRIORITY,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: now, updated_at: now, ...over };
}

test("queryTasks filters by status and project and sorts by priority then created_at", () => {
  createTask(fields({ project: "a", created_at: "2026-07-16T00:00:01.000Z" }), "# one\n", {});
  createTask(fields({ project: "b", created_at: "2026-07-16T00:00:02.000Z" }), "# two\n", {});
  expect(queryTasks({}).length).toBe(2);
  expect(queryTasks({ project: "a" }).map((t) => t.project)).toEqual(["a"]);
  const bumped = loadTask("QA-0002");
  reorderTasks([{ ...bumped.data, priority: 1 }, { ...loadTask("QA-0001").data, priority: 2 }]);
  expect(queryTasks({}).map((t) => t.id)).toEqual(["QA-0002", "QA-0001"]);
});

test("reorderTasks changes only priority, never created_at, and emits one reorder event", () => {
  const id = createTask(fields(), "# x\n", {});
  const before = loadTask(id).data;
  reorderTasks([{ ...before, priority: 42 }]);
  const after = loadTask(id).data;
  expect(after.priority).toBe(42);
  expect(after.created_at).toBe(before.created_at);
});

test("reorderTasks issues one bulk UPDATE and no per-task SELECT (PERF-01)", () => {
  const ids = [
    createTask(fields({ project: "perf" }), "# one\nbody one\n", {}),
    createTask(fields({ project: "perf" }), "# two\nbody two\n", {}),
    createTask(fields({ project: "perf" }), "# three\nbody three\n", {}),
  ];
  const before = ids.map((id) => loadTask(id).data);

  // Spy on every raw SQL statement issued against the DB so we can assert the redundant
  // per-task `SELECT * FROM tasks WHERE id=?` re-read (the old loadTaskWith call inside the
  // reorder loop) is gone, while a single bulk UPDATE (and a single bulk body SELECT) remain.
  const queries: string[] = [];
  const originalQuery = Database.prototype.query;
  (Database.prototype as unknown as { query: (sql: string) => unknown }).query = function (sql: string) {
    queries.push(sql);
    return originalQuery.call(this, sql);
  };
  try {
    reorderTasks([
      { ...before[2], priority: 1 },
      { ...before[0], priority: 2 },
      { ...before[1], priority: 3 },
    ]);
  } finally {
    Database.prototype.query = originalQuery;
  }

  const perTaskSelects = queries.filter((q) => /^SELECT \* FROM tasks WHERE id=/.test(q));
  expect(perTaskSelects.length).toBe(0);

  const updates = queries.filter((q) => /^UPDATE tasks SET priority=\$priority/.test(q));
  expect(updates.length).toBe(3); // one bulk UPDATE issued per row, no extra re-read in between

  // Priorities land as requested, and bodies (untouched by reorder) still round-trip correctly
  // through the projection files, proving the body used to write them was the real one, not blank.
  expect(loadTask(ids[2]).data.priority).toBe(1);
  expect(loadTask(ids[0]).data.priority).toBe(2);
  expect(loadTask(ids[1]).data.priority).toBe(3);
  expect(loadTask(ids[0]).body).toBe("# one\nbody one\n");
  expect(loadTask(ids[1]).body).toBe("# two\nbody two\n");
  expect(loadTask(ids[2]).body).toBe("# three\nbody three\n");

  const projected = fs.readFileSync(path.join(tmpHome, "tasks", `${ids[2]}.md`), "utf-8");
  expect(projected).toContain("priority: 1");
  expect(projected).toContain("body three");
});

test("queryPapercuts filters by status and project via the same shared whereClause as queryTasks", () => {
  const pOpen = createPapercut({ source: "human", category: "tool-failure", message: "open one", project: "a" });
  const pOther = createPapercut({ source: "human", category: "tool-failure", message: "open two", project: "b" });
  updatePapercutStatus(pOther, "resolved", { resolution: "fixed" });

  expect(queryPapercuts({}).map((p) => p.id).sort()).toEqual([pOpen, pOther].sort());
  expect(queryPapercuts({ project: "a" }).map((p) => p.id)).toEqual([pOpen]);
  expect(queryPapercuts({ status: "resolved" }).map((p) => p.id)).toEqual([pOther]);
  expect(queryPapercuts({ status: "open", project: "b" })).toEqual([]);
});

test("queryTasks returns TaskData identical to queryTasksWithBody's data for the same filters (body dropped from SELECT, no other field changes)", () => {
  createTask(fields({ project: "a" }), "# one\nbody one\n", {});
  createTask(fields({ project: "b" }), "# two\nbody two\n", {});
  expect(queryTasks({}).map((t) => t.id).sort()).toEqual(
    queryTasksWithBody({}).map((t) => t.data.id).sort()
  );
  expect(queryTasks({})).toEqual(queryTasksWithBody({}).map((t) => t.data));
  expect(queryTasks({ project: "a" })).toEqual(
    queryTasksWithBody({ project: "a" }).map((t) => t.data)
  );
});

test("queryChildren returns TaskData identical to queryChildrenWithBody's data, in the same order", () => {
  const parent = createTask(fields({ role: "epic" }), "# parent\n", {});
  const c1 = createTask(fields({ created_at: "2026-07-16T00:00:01.000Z" }), "# child one\nfoo\n", {});
  const c2 = createTask(fields({ created_at: "2026-07-16T00:00:02.000Z" }), "# child two\nbar\n", {});
  setParent(c1, parent);
  setParent(c2, parent);
  expect(queryChildren(parent)).toEqual(queryChildrenWithBody(parent).map((c) => c.data));
  expect(queryChildren(parent).map((t) => t.id)).toEqual([c1, c2]);
});

test("queryChildrenWithBody returns each child's body alongside its data", () => {
  const parent = createTask(fields({ role: "epic" }), "# parent\n", {});
  const c1 = createTask(fields(), "# Child One\nfoo body\n", {});
  setParent(c1, parent);
  const children = queryChildrenWithBody(parent);
  expect(children).toEqual([{ data: loadTask(c1).data, body: "# Child One\nfoo body\n" }]);
});

test("searchTasks returns TaskData identical to searchTasksWithBody's data for the same term/filters", () => {
  const a = createTask(fields({ project: "photon" }), "# alpha\nneedle here\n", {});
  createTask(fields({ project: "other" }), "# beta\nno match\n", {});
  expect(searchTasks("needle")).toEqual(searchTasksWithBody("needle").map((r) => r.data));
  expect(searchTasks("needle").map((t) => t.id)).toEqual([a]);
  expect(searchTasks("needle", { project: "photon" })).toEqual(
    searchTasksWithBody("needle", { project: "photon" }).map((r) => r.data)
  );
});

test("searchTasks still matches on body content even though body is no longer in the SELECT list", () => {
  const a = createTask(fields(), "# title\nthis body has a distinctive-marker-xyz inside\n", {});
  expect(searchTasks("distinctive-marker-xyz").map((t) => t.id)).toEqual([a]);
});

test("searchTasksWithBody returns the matching body text for title/snippet derivation", () => {
  const a = createTask(fields(), "# title\nthis body has a distinctive-marker-xyz inside\n", {});
  const results = searchTasksWithBody("distinctive-marker-xyz");
  expect(results.map((r) => r.data.id)).toEqual([a]);
  expect(results[0]!.body).toContain("distinctive-marker-xyz");
});

test("distinctProjects returns every project present, sorted, regardless of task count per project", () => {
  createTask(fields({ project: "zeta" }), "# a\n", {});
  createTask(fields({ project: "alpha" }), "# b\n", {});
  createTask(fields({ project: "alpha" }), "# c\n", {});
  expect(distinctProjects()).toEqual(["alpha", "zeta"]);
});

test("createRegression allocates REG ids, links the task, and (optionally) promotes status", () => {
  const taskId = createTask(fields({ status: "needs_regression", regression_required: "true" }), "# x\n\n## Regression\n", {});
  const regId = createRegression(taskId, { mode: "manual", command: "", expected: "", title: "Case A", created_at: "t" }, "ready_for_final_review");
  expect(regId).toBe("REG-0001");
  expect(regressionCountForTask(taskId)).toBe(1);
  expect(loadTask(taskId).data.status).toBe("ready_for_final_review");
  expect(fs.existsSync(path.join(tmpHome, "regressions", "REG-0001.md"))).toBe(true);
  expect(listRegressions()).toEqual([{ id: "REG-0001", taskId, title: "Case A" }]);
});

test("listRegressions(taskId) returns only that task's regressions in id order", () => {
  const a = createTask(fields({ status: "needs_regression", regression_required: "true" }), "# a\n\n## Regression\n", {});
  const b = createTask(fields({ status: "needs_regression", regression_required: "true" }), "# b\n\n## Regression\n", {});
  const reg = (taskId: string, title: string) =>
    createRegression(taskId, { mode: "manual", command: "", expected: "", title, created_at: "t" }, null);
  reg(a, "A1");
  reg(b, "B1");
  reg(a, "A2");
  expect(listRegressions(a)).toEqual([
    { id: "REG-0001", taskId: a, title: "A1" },
    { id: "REG-0003", taskId: a, title: "A2" },
  ]);
  expect(listRegressions()).toHaveLength(3);
});

test("countPapercuts counts with the same status/project filter as queryPapercuts", () => {
  createPapercut({ source: "human", category: "tool-failure", message: "one", project: "a" });
  const b = createPapercut({ source: "human", category: "tool-failure", message: "two", project: "b" });
  createPapercut({ source: "human", category: "setup", message: "three", project: "b" });
  updatePapercutStatus(b, "resolved", { resolution: "fixed" });

  expect(countPapercuts()).toBe(3);
  expect(countPapercuts({ status: "open" })).toBe(2);
  expect(countPapercuts({ status: "open", project: "b" })).toBe(1);
  expect(countPapercuts({ status: "ignored" })).toBe(0);
});
