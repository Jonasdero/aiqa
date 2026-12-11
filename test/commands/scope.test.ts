import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";
import { runScopeSet, runScopeShow, formatTaskScope } from "../../src/commands/scope";
import { showTaskJson } from "../../src/commands/show";
import { loadTask, updateTask, getTaskScope, computeScopeCheck } from "../../src/core/store";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;
let targetRepo: string;

function git(args: string[]) {
  return execFileSync("git", ["-C", targetRepo, ...args], { encoding: "utf8" });
}

function initTargetRepo(): void {
  targetRepo = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-scope-target-"));
  git(["init"]);
  git(["config", "user.email", "test@example.com"]);
  git(["config", "user.name", "Test"]);
  fs.mkdirSync(path.join(targetRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(targetRepo, "src", "foo.ts"), "export const foo = 1;\n");
  fs.writeFileSync(path.join(targetRepo, "src", "bar.ts"), "export const bar = 1;\n");
  git(["add", "-A"]);
  git(["commit", "-m", "initial commit"]);
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-scope-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  initTargetRepo();
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(targetRepo, { recursive: true, force: true });
});

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  const updated = body.replace("- [ ]", "- [x] verified manually");
  updateTask(id, data, updated, "comment", {});
}

function newTaskAgainstTargetRepo(extraFlags: Record<string, string | boolean> = {}) {
  return runNew("bug", {
    project: "photon",
    title: "Scoped bug",
    description: "Change-scope manifest coverage.",
    repo: targetRepo,
    ...extraFlags,
  });
}

test("scope set persists a manifest with files and globs", () => {
  const id = newTaskAgainstTargetRepo();
  const scope = runScopeSet(id, { files: "src/foo.ts, src/bar.ts", glob: "src/generated/**" });
  expect(scope.files).toEqual(["src/foo.ts", "src/bar.ts"]);
  expect(scope.globs).toEqual(["src/generated/**"]);
  expect(scope.baselineRepo).toBe(fs.realpathSync(targetRepo));
  expect(scope.baselineCommit).not.toBe("");

  const loaded = getTaskScope(id);
  expect(loaded).not.toBeNull();
  expect(loaded!.files).toEqual(["src/foo.ts", "src/bar.ts"]);

  const shown = runScopeShow(id);
  expect(formatTaskScope(shown)).toContain("src/foo.ts");
});

test("scope set requires at least one of --files or --glob", () => {
  const id = newTaskAgainstTargetRepo();
  expect(() => runScopeSet(id, {})).toThrow(/requires at least one/);
});

test("computeScopeCheck reports no manifest when scope was never set", () => {
  const id = newTaskAgainstTargetRepo();
  const check = computeScopeCheck(id);
  expect(check.manifestSet).toBe(false);
});

test("in-scope changes: no out-of-scope files and no warning at done time", () => {
  const id = newTaskAgainstTargetRepo();
  runScopeSet(id, { files: "src/foo.ts" });

  // Touch only the declared file.
  fs.writeFileSync(path.join(targetRepo, "src", "foo.ts"), "export const foo = 2;\n");

  const check = computeScopeCheck(id);
  if (!check.manifestSet) throw new Error("expected manifest to be set");
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.changedFiles).toEqual(["src/foo.ts"]);
    expect(check.outOfScopeFiles).toEqual([]);
  }

  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    runDone(id);
  } finally {
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("outside it"))).toBe(false);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});

test("out-of-scope changes: warns (does not block) at done time and surfaces via show --json", () => {
  const id = newTaskAgainstTargetRepo();
  runScopeSet(id, { files: "src/foo.ts" });

  // Touch a file NOT in the declared scope.
  fs.writeFileSync(path.join(targetRepo, "src", "bar.ts"), "export const bar = 2;\n");

  const check = computeScopeCheck(id);
  if (!check.manifestSet) throw new Error("expected manifest to be set");
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.outOfScopeFiles).toEqual(["src/bar.ts"]);
  }

  const shown = showTaskJson(id);
  expect(shown.scopeCheck?.manifestSet).toBe(true);

  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    expect(() => runDone(id)).not.toThrow();
  } finally {
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("src/bar.ts"))).toBe(true);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});

test("glob patterns cover nested paths declared in scope", () => {
  const id = newTaskAgainstTargetRepo();
  runScopeSet(id, { glob: "src/**" });
  fs.mkdirSync(path.join(targetRepo, "src", "nested"), { recursive: true });
  fs.writeFileSync(path.join(targetRepo, "src", "nested", "deep.ts"), "export const deep = 1;\n");

  const check = computeScopeCheck(id);
  if (!check.manifestSet) throw new Error("expected manifest to be set");
  expect(check.checked).toBe(true);
  if (check.checked) {
    expect(check.changedFiles).toEqual(["src/nested/deep.ts"]);
    expect(check.outOfScopeFiles).toEqual([]);
  }
});

test("computeScopeCheck reports not-checked when no repo path can be resolved", () => {
  const id = runNew("bug", { project: "no-repo-project", title: "Unscoped", description: "No repo configured." });
  runScopeSet(id, { files: "src/foo.ts" });
  const check = computeScopeCheck(id);
  if (!check.manifestSet) throw new Error("expected manifest to be set");
  expect(check.checked).toBe(false);
});
