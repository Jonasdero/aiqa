import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { hasGitRepo, gitLogForTask, gitDiffForTask, assertValidTaskId, assertValidCommit, isCurrentHead, resolveHeadOnce, runGit } from "../../src/core/git";
import { runGitInit } from "../../src/commands/git";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-gq-")); process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true }); });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("hasGitRepo is false before init and true after", () => {
  expect(hasGitRepo()).toBe(false);
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  expect(hasGitRepo()).toBe(true);
});

test("gitLogForTask returns structured entries for a task's projection", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const log = gitLogForTask(id);
  expect(log.length).toBeGreaterThanOrEqual(1);
  expect(log[0].hash).toMatch(/^[0-9a-f]{7,}$/);
  expect(typeof gitDiffForTask(id)).toBe("string");
});

test("assertValidTaskId accepts a well-formed id and rejects a malformed one", () => {
  expect(() => assertValidTaskId("QA-0001")).not.toThrow();
  expect(() => assertValidTaskId("../../etc")).toThrow("Invalid task id: ../../etc");
  expect(() => assertValidTaskId("")).toThrow();
});

test("assertValidCommit accepts short hash, full hash, and HEAD~N forms, and rejects a flag-like value", () => {
  expect(() => assertValidCommit("abcd")).not.toThrow();
  expect(() => assertValidCommit("a".repeat(40))).not.toThrow();
  expect(() => assertValidCommit("HEAD")).not.toThrow();
  expect(() => assertValidCommit("HEAD~3")).not.toThrow();
  expect(() => assertValidCommit("--foo")).toThrow("Invalid commit: --foo");
});

test("gitLogForTask() with no id returns whole-repo history", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const log = gitLogForTask();
  expect(log.length).toBeGreaterThanOrEqual(1);
});

test("gitDiffForTask() with no id returns the whole-repo diff as a string", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  expect(typeof gitDiffForTask()).toBe("string");
});

test("gitLogForTask returns an empty array when the task file was never committed", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  expect(gitLogForTask("QA-9999")).toEqual([]);
});

test("gitLogForTask and gitDiffForTask reject an invalid task id before touching git", () => {
  expect(() => gitLogForTask("../evil")).toThrow("Invalid task id: ../evil");
  expect(() => gitDiffForTask("../evil")).toThrow("Invalid task id: ../evil");
});

// --- Task 3: HEAD resolved once per batch --------------------------------------------------------

test("isCurrentHead with an explicit resolvedHead uses the passed-in value, not the real repo HEAD", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const realHead = runGit(["rev-parse", "HEAD"]).trim();

  // Passed-in value does NOT match the real HEAD -> false, even though it's a well-formed commit.
  expect(isCurrentHead(realHead, "a".repeat(40))).toBe(false);
  // Passed-in value DOES match a fabricated (non-real) "HEAD" string -> true.
  expect(isCurrentHead("deadbeef", "deadbeef")).toBe(true);
});

test("isCurrentHead omitting resolvedHead still resolves the real HEAD (unchanged behavior)", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const realHead = runGit(["rev-parse", "HEAD"]).trim();

  expect(isCurrentHead(realHead)).toBe(true);
  expect(isCurrentHead("a".repeat(40))).toBe(false);
});

test("resolveHeadOnce returns null when there is no git repo", () => {
  expect(resolveHeadOnce()).toBeNull();
});

test("resolveHeadOnce returns the current HEAD hash once a repo exists", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const realHead = runGit(["rev-parse", "HEAD"]).trim();
  expect(resolveHeadOnce()).toBe(realHead);
});
