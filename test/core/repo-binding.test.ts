import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";
import { runScopeSet } from "../../src/commands/scope";
import { checkRepoBinding, formatRepoBindingWarnings, loadTask, updateTask } from "../../src/core/store";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;
let targetRepo: string;
let otherRepo: string;

function git(repo: string, args: string[]) {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-repo-binding-"));
  git(dir, ["init"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "file.ts"), "export const x = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-repo-binding-home-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  targetRepo = initRepo();
  otherRepo = initRepo();
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(targetRepo, { recursive: true, force: true });
  fs.rmSync(otherRepo, { recursive: true, force: true });
});

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  const updated = body.replace("- [ ]", "- [x] verified manually");
  updateTask(id, data, updated, "comment", {});
}

test("checkRepoBinding reports checked: false when the task has no repo declared", () => {
  const id = runNew("bug", { project: "photon", title: "No repo", description: "No repo declared." });
  const check = checkRepoBinding(id, targetRepo);
  expect(check.checked).toBe(false);
  if (!check.checked) expect(check.reason).toMatch(/no repo declared/);
});

test("checkRepoBinding reports no mismatch when cwd is the task's declared repo", () => {
  const id = runNew("bug", { project: "photon", title: "Matched", description: "Matching checkout.", repo: targetRepo });
  const check = checkRepoBinding(id, targetRepo);
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.repoMismatch).toBe(false);
    expect(check.branchMismatch).toBe(false);
    expect(check.unrelatedDirtyFiles).toEqual([]);
  }
  expect(formatRepoBindingWarnings(id, check)).toEqual([]);
});

test("checkRepoBinding flags a repo mismatch when cwd resolves to a different repo", () => {
  const id = runNew("bug", { project: "photon", title: "Mismatched", description: "Wrong checkout.", repo: targetRepo });
  const check = checkRepoBinding(id, otherRepo);
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.repoMismatch).toBe(true);
    expect(check.cwdRepoRoot).toBe(fs.realpathSync(otherRepo));
    expect(check.declaredRepo).toBe(fs.realpathSync(targetRepo));
  }
  const warnings = formatRepoBindingWarnings(id, check);
  expect(warnings.some((w) => w.includes("different repo"))).toBe(true);
});

test("checkRepoBinding flags a branch mismatch when the repo matches but the branch doesn't", () => {
  git(targetRepo, ["checkout", "-b", "feature/other"]);
  const id = runNew("bug", {
    project: "photon",
    title: "Branch mismatch",
    description: "Wrong branch.",
    repo: targetRepo,
    branch: "main",
  });
  const check = checkRepoBinding(id, targetRepo);
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.repoMismatch).toBe(false);
    expect(check.branchMismatch).toBe(true);
    expect(check.cwdBranch).toBe("feature/other");
  }
  const warnings = formatRepoBindingWarnings(id, check);
  expect(warnings.some((w) => w.includes("declares branch main"))).toBe(true);
});

test("checkRepoBinding surfaces unrelated dirty files in a mismatched repo", () => {
  fs.writeFileSync(path.join(otherRepo, "noise.ts"), "export const noise = 1;\n");
  const id = runNew("bug", { project: "photon", title: "Dirty other repo", description: "Dirty unrelated repo.", repo: targetRepo });
  const check = checkRepoBinding(id, otherRepo);
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.unrelatedDirtyFiles).toContain("noise.ts");
  }
});

test("checkRepoBinding reuses the change-scope manifest to flag unrelated dirty files in a matching repo", () => {
  const id = runNew("bug", { project: "photon", title: "Scoped", description: "Scope drift in matching repo.", repo: targetRepo });
  runScopeSet(id, { files: "file.ts" });
  fs.writeFileSync(path.join(targetRepo, "unrelated.ts"), "export const unrelated = 1;\n");

  const check = checkRepoBinding(id, targetRepo);
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.repoMismatch).toBe(false);
    expect(check.unrelatedDirtyFiles).toEqual(["unrelated.ts"]);
  }
});

test("aiqa done warns (does not block) when run from a mismatched checkout", () => {
  const id = runNew("bug", { project: "photon", title: "Done mismatch", description: "Done from the wrong checkout.", repo: targetRepo });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  const originalCwd = process.cwd();
  try {
    process.chdir(otherRepo);
    expect(() => runDone(id)).not.toThrow();
  } finally {
    process.chdir(originalCwd);
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("different repo"))).toBe(true);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});

test("aiqa done produces no repo-binding warning when run from the matching checkout", () => {
  const id = runNew("bug", { project: "photon", title: "Done match", description: "Done from the right checkout.", repo: targetRepo });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  const originalCwd = process.cwd();
  try {
    process.chdir(targetRepo);
    runDone(id);
  } finally {
    process.chdir(originalCwd);
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("different repo"))).toBe(false);
  expect(warnings.some((args) => String(args[0]).includes("declares branch"))).toBe(false);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});
