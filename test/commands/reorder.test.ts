import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { loadReorderCandidates, persistReorder, runReorderApply } from "../../src/commands/reorder";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-reorder-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("loadReorderCandidates defaults to every task across every status, sorted by priority", () => {
  const first = runNew("bug", { project: "photon", title: "A", description: "First." });
  const second = runNew("bug", { project: "photon", title: "B", description: "Second." });
  runMove(second, "ready_for_ai");

  const candidates = loadReorderCandidates();
  expect(candidates.map((t) => t.id)).toEqual([first, second]);
});

test("loadReorderCandidates filters by status and project", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A." });
  const b = runNew("bug", { project: "titan", title: "B", description: "B." });
  runMove(a, "ready_for_ai");
  runMove(b, "ready_for_ai");

  const candidates = loadReorderCandidates({ status: "ready_for_ai", project: "titan" });
  expect(candidates.map((t) => t.id)).toEqual([b]);
});

test("persistReorder writes new priority values without touching the task body", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A." });
  const candidates = loadReorderCandidates();
  const renumbered = candidates.map((t) => ({ ...t, priority: 42 }));

  persistReorder(renumbered);

  const { data, body } = readTask(taskFilePath(id));
  expect(data.priority).toBe(42);
  expect(body).toContain("# A");
});

test("runReorderApply persists the exact requested order, renumbered with the standard step", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A." });
  const b = runNew("bug", { project: "photon", title: "B", description: "B." });
  const c = runNew("bug", { project: "photon", title: "C", description: "C." });

  runReorderApply([c, a, b]);

  const { data: dataA } = readTask(taskFilePath(a));
  const { data: dataB } = readTask(taskFilePath(b));
  const { data: dataC } = readTask(taskFilePath(c));
  expect(dataC.priority).toBe(10);
  expect(dataA.priority).toBe(20);
  expect(dataB.priority).toBe(30);
});

test("runReorderApply respects status/project filters when validating scope", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A." });
  const b = runNew("bug", { project: "titan", title: "B", description: "B." });
  runMove(a, "ready_for_ai");
  runMove(b, "ready_for_ai");

  runReorderApply([b], { status: "ready_for_ai", project: "titan" });

  const { data: dataB } = readTask(taskFilePath(b));
  expect(dataB.priority).toBe(10);
});

test("runReorderApply throws and persists nothing when the id list does not match the scope exactly", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A." });
  const b = runNew("bug", { project: "photon", title: "B", description: "B." });

  expect(() => runReorderApply([a])).toThrow(
    `--apply list is missing task ids currently in scope: ${b}`
  );

  const { data: dataA } = readTask(taskFilePath(a));
  const { data: dataB } = readTask(taskFilePath(b));
  expect(dataA.priority).toBe(100);
  expect(dataB.priority).toBe(100);
});
