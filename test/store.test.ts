import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb } from "../src/core/db";
import { createTask, loadTask, taskExists, updateTask, renderTaskMarkdown, createPapercut, loadPapercut, promotePapercut } from "../src/core/store";
import { DEFAULT_PRIORITY, type TaskData } from "../src/core/task";
import { taskFilePath } from "../src/core/task";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-store-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

function newFields(over: Partial<TaskData> = {}): Omit<TaskData, "id"> {
  const now = "2026-07-16T00:00:00.000Z";
  return {
    type: "bug", project: "photon", status: "backlog", risk: "medium", priority: DEFAULT_PRIORITY,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: now, updated_at: now, ...over,
  };
}

test("createTask allocates sequential ids and writes the projection file", () => {
  const a = createTask(newFields(), "# A\n\n## Context\nfirst\n", { type: "bug" });
  const b = createTask(newFields(), "# B\n\n## Context\nsecond\n", { type: "bug" });
  expect(a).toBe("QA-0001");
  expect(b).toBe("QA-0002");
  expect(fs.existsSync(taskFilePath(a))).toBe(true);
  const raw = fs.readFileSync(taskFilePath(a), "utf-8");
  expect(raw).toContain("id: QA-0001");
  expect(raw).toContain("priority: 100");
  expect(raw).toContain("# A");
});

test("loadTask round-trips the stored data and body", () => {
  const id = createTask(newFields({ risk: "high" }), "# Title\n\n## Context\nbody text\n", {});
  const { data, body } = loadTask(id);
  expect(data.id).toBe(id);
  expect(data.risk).toBe("high");
  expect(data.priority).toBe(100);
  expect(data.regression_required).toBe("false");
  expect(body).toContain("body text");
});

test("loadTask throws Task not found for a missing id", () => {
  getDb().close();
  expect(() => loadTask("QA-9999")).toThrow("Task not found: QA-9999");
});

test("taskExists reflects presence", () => {
  const id = createTask(newFields(), "# X\n", {});
  expect(taskExists(id)).toBe(true);
  expect(taskExists("QA-9999")).toBe(false);
});

test("updateTask stamps updated_at, preserves created_at, and rewrites the projection", () => {
  const id = createTask(newFields(), "# X\n\n## History\n- 2026-07-16T00:00:00.000Z: created\n", {});
  const { data, body } = loadTask(id);
  updateTask(id, { ...data, status: "ready_for_ai" }, body + "\n- moved\n", "move", { from: "backlog", to: "ready_for_ai" });
  const after = loadTask(id);
  expect(after.data.status).toBe("ready_for_ai");
  expect(after.data.created_at).toBe(data.created_at);
  expect(after.data.updated_at).not.toBe(data.updated_at);
  expect(fs.readFileSync(taskFilePath(id), "utf-8")).toContain("status: ready_for_ai");
});

test("createTask records exactly one 'new' event; updateTask appends its command event", () => {
  const id = createTask(newFields(), "# X\n", {});
  const { data, body } = loadTask(id);
  updateTask(id, data, body, "move", {});
  const db = getDb();
  const rows = db.query("SELECT command FROM events WHERE task_id=? ORDER BY id").all(id) as { command: string }[];
  db.close();
  expect(rows.map((r) => r.command)).toEqual(["new", "move"]);
});

test("promotePapercut atomically creates a task and flips the papercut to promoted", () => {
  const papercutId = createPapercut({ source: "human", category: "tool-failure", message: "some flaky thing", project: "photon" });
  const taskFields = newFields({ project: "photon" });
  const newTaskId = promotePapercut(papercutId, taskFields, "# Some flaky thing\n\n## Context\ndetails\n", { type: "bug", project: "photon" });

  const { data, body } = loadTask(newTaskId);
  expect(data.project).toBe("photon");
  expect(body).toContain("Some flaky thing");

  const papercut = loadPapercut(papercutId);
  expect(papercut.status).toBe("promoted");
  expect(papercut.aiqaTaskId).toBe(newTaskId);
});

test("renderTaskMarkdown reproduces the frontmatter field order of a legacy file", () => {
  const id = createTask(newFields(), "# X\n", {});
  const { data, body } = loadTask(id);
  const md = renderTaskMarkdown(data, body);
  const frontmatter = md.split("---\n")[1];
  const keys = frontmatter.trim().split("\n").map((l) => l.slice(0, l.indexOf(":")));
  expect(keys).toEqual(["id","type","project","status","risk","priority","repo","branch","commit","pr","linear_id","github_issue","regression_required","created_at","updated_at","parent_id","role","legacy_id"]);
});
