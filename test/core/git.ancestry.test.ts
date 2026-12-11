import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isAncestorOfHead, runGit } from "../../src/core/git";
import { runGitInit } from "../../src/commands/git";
import { createTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
function base() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-git-ancestry-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("isAncestorOfHead returns true for an empty commit (nothing recorded to compare)", () => {
  expect(isAncestorOfHead("")).toBe(true);
});

test("isAncestorOfHead returns true when there is no git repo at all", () => {
  createTask(base(), "# T\n", { type: "bug" });
  expect(isAncestorOfHead("a".repeat(40))).toBe(true);
});

test("isAncestorOfHead returns true for the current HEAD itself", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const head = runGit(["rev-parse", "HEAD"]).trim();
  expect(isAncestorOfHead(head)).toBe(true);
});

test("isAncestorOfHead returns true for an older commit still reachable from HEAD after new commits land", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  const olderCommit = runGit(["rev-parse", "HEAD"]).trim();

  // Land a new commit on top so olderCommit is now an ancestor, not the tip.
  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "extra commit"]);

  expect(isAncestorOfHead(olderCommit)).toBe(true);
});

test("isAncestorOfHead returns false for a commit that is no longer an ancestor of HEAD (rewritten history)", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "extra commit"]);
  const strandedCommit = runGit(["rev-parse", "HEAD"]).trim();

  // Reset HEAD back to its parent, simulating history that moved on without strandedCommit --
  // strandedCommit is no longer reachable from the new HEAD.
  runGit(["reset", "--hard", "HEAD~1"]);

  expect(isAncestorOfHead(strandedCommit)).toBe(false);
});

test("isAncestorOfHead rejects a malformed commit before shelling out", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit();
  expect(() => isAncestorOfHead("--not-a-real-commit")).toThrow("Invalid commit");
});
