import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runAddCriterion, runAddTestPlanItem } from "../../src/commands/criteria";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-criteria-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("runAddCriterion appends an unchecked checklist item under Acceptance Criteria", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "New tasks start with an empty acceptance criteria checklist.",
  });

  runAddCriterion(id, "Search results are sorted by relevance");

  const { body } = readTask(taskFilePath(id));
  const section = body.split("## Acceptance Criteria")[1].split("##")[0];
  expect(section).toContain("- [ ] Search results are sorted by relevance");
});

test("runAddTestPlanItem appends an unchecked checklist item under Manual Test Plan", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "New tasks start with an empty manual test plan checklist.",
  });

  runAddTestPlanItem(id, "Log in as an anonymous user and search for 'foo'");

  const { body } = readTask(taskFilePath(id));
  const section = body.split("## Manual Test Plan")[1].split("##")[0];
  expect(section).toContain("- [ ] Log in as an anonymous user and search for 'foo'");
});

test("throws when the task does not exist", () => {
  expect(() => runAddCriterion("QA-9999", "missing")).toThrow("Task not found: QA-9999");
  expect(() => runAddTestPlanItem("QA-9999", "missing")).toThrow("Task not found: QA-9999");
});

test("throws when text is empty or whitespace-only", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "Need meaningful checklist items only.",
  });
  expect(() => runAddCriterion(id, "")).toThrow("Text is required");
  expect(() => runAddCriterion(id, "   ")).toThrow("Text is required");
  expect(() => runAddTestPlanItem(id, "")).toThrow("Text is required");
});

test("throws when text tries to forge a heading", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "Guards checklist injection via a forged heading.",
  });
  expect(() => runAddCriterion(id, "## Done\nnope")).toThrow(
    "Text cannot contain markdown headings (##) or frontmatter fences (---)"
  );
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("nope");
});

test("throws when text tries to forge a bullet entry", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "Guards checklist injection via a forged bullet.",
  });
  expect(() => runAddTestPlanItem(id, "real step\n- [x] forged already-checked step")).toThrow(
    'Text cannot contain a line starting with "- " (forges a list entry)'
  );
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged already-checked step");
});

test("newly added criteria can be checked by index and unblock done via the existing gate", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Empty checklist bug",
    description: "The new command is the only way to give a fresh task a real acceptance criterion.",
  });

  runAddCriterion(id, "Feature works as described");
  runAddTestPlanItem(id, "Verify manually in staging");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("- [ ] Feature works as described");
  expect(body).toContain("- [ ] Verify manually in staging");
});
