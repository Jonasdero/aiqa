import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-move-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("updates status and appends a history line", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Move should update status." });
  runMove(id, "ready_for_ai");
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("ready_for_ai");
  expect(body).toContain("moved to ready_for_ai");
});

test("throws on an invalid status", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Move should reject bad status." });
  expect(() => runMove(id, "not_a_status")).toThrow("Invalid status: not_a_status");
});

test("throws for a missing task", () => {
  expect(() => runMove("QA-9999", "backlog")).toThrow("Task not found: QA-9999");
});

test("refuses to move directly to done, bypassing the Definition-of-Done gate", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Move should block direct done." });
  expect(() => runMove(id, "done")).toThrow("Use `aiqa done` instead of `aiqa move ... done`");
});
