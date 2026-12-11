import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { serializeFrontmatter } from "../../src/core/frontmatter";
import {
  createTask,
  loadTask,
  setParent,
  clearParent,
  queryChildren,
  childProgress,
  importFromMarkdown,
  migrateFromMarkdown,
} from "../../src/core/store";
import { nowIso, taskFilePath, type TaskData } from "../../src/core/task";

let tmpHome: string;

function base(overrides: Partial<Omit<TaskData, "id">> = {}): Omit<TaskData, "id"> {
  const at = nowIso();
  return {
    type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
    ...overrides,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-hier-store-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("setParent succeeds assigning a task to an epic and round-trips through the projection", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  setParent(child, epic);
  const { data } = loadTask(child);
  expect(data.parent_id).toBe(epic);
  const projection = fs.readFileSync(taskFilePath(child), "utf-8");
  expect(projection).toContain(`parent_id: ${epic}`);
});

test("setParent rejects assigning a non-epic parent", () => {
  const notEpic = createTask(base(), "# Not an epic\n", { type: "bug" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  expect(() => setParent(child, notEpic)).toThrow(/must have role "epic"/);
  expect(loadTask(child).data.parent_id).toBeNull();
});

test("setParent rejects a missing parent id", () => {
  const child = createTask(base(), "# Child\n", { type: "bug" });
  expect(() => setParent(child, "QA-9999")).toThrow(/does not exist/);
});

test("clearParent removes the link without needing validation", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  setParent(child, epic);
  clearParent(child);
  expect(loadTask(child).data.parent_id).toBeNull();
});

test("createTask validates parent_id/role before allocating the child id", () => {
  const notEpic = createTask(base(), "# Not an epic\n", { type: "bug" });
  expect(() => createTask(base({ parent_id: notEpic }), "# Child\n", { type: "bug" })).toThrow(
    /must have role "epic"/
  );
});

test("createTask succeeds when parent_id points at a real epic", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  const child = createTask(base({ parent_id: epic }), "# Child\n", { type: "bug" });
  expect(loadTask(child).data.parent_id).toBe(epic);
});

test("queryChildren and childProgress count correctly", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  const c1 = createTask(base({ parent_id: epic }), "# C1\n", { type: "bug" });
  const c2 = createTask(base({ parent_id: epic, status: "done" }), "# C2\n", { type: "bug" });
  const c3 = createTask(base({ parent_id: epic, status: "done" }), "# C3\n", { type: "bug" });
  createTask(base(), "# Unrelated\n", { type: "bug" }); // not a child, must not be counted

  const children = queryChildren(epic).map((t) => t.id).sort();
  expect(children).toEqual([c1, c2, c3].sort());

  expect(childProgress(epic)).toEqual({ done: 2, total: 3 });
});

test("childProgress returns zeroes for an epic with no children", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  expect(childProgress(epic)).toEqual({ done: 0, total: 0 });
});

test("importFromMarkdown rejects a hand-edited parent_id pointing at a non-existent task", () => {
  const child = createTask(base(), "# Child\n", { type: "bug" });
  const { data, body } = loadTask(child);
  fs.writeFileSync(
    taskFilePath(child),
    serializeFrontmatter({ ...data, priority: String(data.priority), parent_id: "QA-9999" } as unknown as Record<string, string>, body)
  );
  expect(() => importFromMarkdown(child)).toThrow(/does not exist/);
  // Rejected import must not have applied the invalid parent_id.
  expect(loadTask(child).data.parent_id).toBeNull();
});

test("importFromMarkdown rejects a hand-edited parent_id pointing at a non-epic task", () => {
  const notEpic = createTask(base(), "# Not an epic\n", { type: "bug" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  const { data, body } = loadTask(child);
  fs.writeFileSync(
    taskFilePath(child),
    serializeFrontmatter({ ...data, priority: String(data.priority), parent_id: notEpic } as unknown as Record<string, string>, body)
  );
  expect(() => importFromMarkdown(child)).toThrow(/must have role "epic"/);
});

test("importFromMarkdown accepts and round-trips a valid hand-edited parent_id", () => {
  const epic = createTask(base({ role: "epic" }), "# Epic\n", { type: "bug" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  const { data, body } = loadTask(child);
  fs.writeFileSync(
    taskFilePath(child),
    serializeFrontmatter({ ...data, priority: String(data.priority), parent_id: epic, legacy_id: data.legacy_id ?? "" } as unknown as Record<string, string>, body)
  );
  const result = importFromMarkdown(child);
  expect(result.updated).toBe(1);
  expect(loadTask(child).data.parent_id).toBe(epic);
});

function legacyTaskFile(tmp: string, id: string, extra: Record<string, string> = {}, body?: string) {
  const data = {
    id, type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: "100", repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
  fs.writeFileSync(path.join(tmp, "tasks", `${id}.md`), serializeFrontmatter(data, body ?? `# ${id}\n`));
}

test("migrateFromMarkdown links a child whose file sorts before its parent's file", () => {
  // QA-0001 (child) sorts alphabetically before QA-0002 (parent epic) — the two-pass migration must
  // still link them correctly despite this ordering, rather than failing the parent_id FK.
  legacyTaskFile(tmpHome, "QA-0001", { parent_id: "QA-0002" });
  legacyTaskFile(tmpHome, "QA-0002", { role: "epic" });

  const counts = migrateFromMarkdown({});
  expect(counts.tasks).toBe(2);
  expect(loadTask("QA-0001").data.parent_id).toBe("QA-0002");
  expect(loadTask("QA-0002").data.role).toBe("epic");
});

test("migrateFromMarkdown rejects a parent_id pointing at a non-epic task", () => {
  legacyTaskFile(tmpHome, "QA-0001", { parent_id: "QA-0002" });
  legacyTaskFile(tmpHome, "QA-0002", {}); // not an epic
  expect(() => migrateFromMarkdown({})).toThrow(/must have role "epic"/);
});

test("migrateFromMarkdown rejects a parent_id referencing an id absent from the file set", () => {
  legacyTaskFile(tmpHome, "QA-0001", { parent_id: "QA-0099" });
  expect(() => migrateFromMarkdown({})).toThrow(/does not exist/);
});

test("import rejects converting a task to an epic to bypass completion requirements", () => {
  const id = createTask(base(), "# Task\n", { type: "bug" });
  const projection = fs.readFileSync(taskFilePath(id), "utf-8");
  fs.writeFileSync(taskFilePath(id), projection.replace("role: task", "role: epic").replace("status: backlog", "status: done"));
  expect(() => importFromMarkdown(id)).toThrow(/role/);
  expect(loadTask(id).data.role).toBe("task");
});

test("import cannot assign a child to a completed epic", () => {
  const epic = createTask(base({ role: "epic", status: "done" }), "# Epic\n", { type: "bug" });
  const id = createTask(base(), "# Child\n", { type: "bug" });
  const { data, body } = loadTask(id);
  fs.writeFileSync(taskFilePath(id), serializeFrontmatter({ ...data, priority: String(data.priority), parent_id: epic, legacy_id: data.legacy_id ?? "" } as unknown as Record<string, string>, body));
  expect(() => importFromMarkdown(id)).toThrow(/already done/);
  expect(loadTask(id).data.parent_id).toBeNull();
});
