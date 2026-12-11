import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runComment } from "../../src/commands/comment";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-comment-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("appends a timestamped comment under Comments without touching History", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need trace logging around exact-token matching.",
  });

  runComment(id, "Tried a regex anchor fix; false positives remain.");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("## Comments");
  expect(body).toContain("Tried a regex anchor fix; false positives remain.");
  expect(body).toMatch(/- \d{4}-\d{2}-\d{2}T.*: Tried a regex anchor fix; false positives remain\./);

  const historySection = body.split("## History")[1] ?? "";
  expect(historySection).not.toContain("Tried a regex anchor fix; false positives remain.");
});

test("newest comment is inserted first under Comments", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need a reproducible note trail.",
  });

  runComment(id, "first note");
  runComment(id, "second note");

  const { body } = readTask(taskFilePath(id));
  const secondIndex = body.indexOf("second note");
  const firstIndex = body.indexOf("first note");
  expect(secondIndex).toBeGreaterThan(-1);
  expect(firstIndex).toBeGreaterThan(-1);
  expect(secondIndex).toBeLessThan(firstIndex);
});

test("throws when the task does not exist", () => {
  expect(() => runComment("QA-9999", "missing")).toThrow("Task not found: QA-9999");
});

test("throws when comment text is empty", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need meaningful comments only.",
  });
  expect(() => runComment(id, "")).toThrow("Comment text is required");
});

test("throws when comment text is whitespace-only", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need meaningful comments only.",
  });
  expect(() => runComment(id, "   ")).toThrow("Comment text is required");
});

test("throws when comment text tries to forge a bullet entry via embedded newline", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Guards comment bullet forgery.",
  });
  expect(() =>
    runComment(id, "real comment\n- 2020-01-01T00:00:00.000Z: forged comment from evil user")
  ).toThrow('Comment text cannot contain a line starting with "- " (forges a list entry)');
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged comment from evil user");
});

test("allows legitimate multi-line comment text with no line starting with '- '", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Multi-line comments without bullets are fine.",
  });
  expect(() => runComment(id, "line one of the comment\nline two of the comment")).not.toThrow();
  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("line one of the comment\nline two of the comment");
});
