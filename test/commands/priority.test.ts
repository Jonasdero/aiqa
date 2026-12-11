import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPriority } from "../../src/commands/priority";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-priority-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("sets an exact integer rank", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 5 });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBe(5);
});

test("throws when the rank is not an integer", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  expect(() => runPriority(id, { rank: 1.5 })).toThrow("Invalid priority rank: 1.5");
});

test("throws when the rank is an unsafe integer that would corrupt on round-trip (exponential notation)", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  expect(() => runPriority(id, { rank: 1e21 })).toThrow("Invalid priority rank: 1e+21");
});

test("round-trips a large-but-safe integer rank exactly", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 900719925474099 });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBe(900719925474099);
});

test("throws when neither a rank nor --top/--bottom is given", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  expect(() => runPriority(id, {})).toThrow("Provide exactly one of: <rank>, --top, --bottom");
});

test("throws when both --top and --bottom are given", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  expect(() => runPriority(id, { top: true, bottom: true })).toThrow(
    "Provide exactly one of: <rank>, --top, --bottom"
  );
});

test("--top moves ahead of every other task in the same status bucket", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A description." });
  const b = runNew("bug", { project: "photon", title: "B", description: "B description." });
  runMove(a, "ready_for_ai");
  runMove(b, "ready_for_ai");
  runPriority(a, { rank: 5 });

  runPriority(b, { top: true });

  const { data: dataA } = readTask(taskFilePath(a));
  const { data: dataB } = readTask(taskFilePath(b));
  expect(dataB.priority).toBeLessThan(dataA.priority);
});

test("--bottom moves behind every other task in the same status bucket", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A description." });
  const b = runNew("bug", { project: "photon", title: "B", description: "B description." });
  runMove(a, "ready_for_ai");
  runMove(b, "ready_for_ai");
  runPriority(a, { rank: 5 });

  runPriority(b, { bottom: true });

  const { data: dataA } = readTask(taskFilePath(a));
  const { data: dataB } = readTask(taskFilePath(b));
  expect(dataB.priority).toBeGreaterThan(dataA.priority);
});

test("--top/--bottom only considers tasks in the same status, ignoring other statuses and projects", () => {
  const a = runNew("bug", { project: "photon", title: "A", description: "A description." });
  const b = runNew("bug", { project: "titan", title: "B", description: "B description." });
  runMove(a, "ready_for_ai");
  runPriority(a, { rank: -50 });

  runPriority(b, { top: true });

  const { data: dataB } = readTask(taskFilePath(b));
  expect(dataB.priority).toBe(100);
});

test("throws when the task does not exist", () => {
  expect(() => runPriority("QA-9999", { rank: 1 })).toThrow("Task not found: QA-9999");
});

test("--top on a task with no peers never demotes it below its current priority", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 5 });
  runPriority(id, { top: true });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBeLessThanOrEqual(5);
});

test("--bottom on a task with no peers never promotes it above its current priority", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 500 });
  runPriority(id, { bottom: true });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBeGreaterThanOrEqual(500);
});

test("--bottom on a task with no peers does not demote a priority already better than default", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 5 });
  runPriority(id, { bottom: true });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBe(5);
});

test("--top on a task with no peers does not promote a priority already worse than default", () => {
  const id = runNew("bug", { project: "photon", title: "A", description: "A description." });
  runPriority(id, { rank: 500 });
  runPriority(id, { top: true });
  const { data } = readTask(taskFilePath(id));
  expect(data.priority).toBe(500);
});
