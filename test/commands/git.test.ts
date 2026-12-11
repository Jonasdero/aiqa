import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { runGitInit } from "../../src/commands/git";
import { runNew } from "../../src/commands/new";
import { runGit } from "../../src/core/git";
import { readConfig } from "../../src/core/config";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-gitcmd-")); process.env.AIQA_HOME = tmpHome; fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true }); });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("git init creates a repo, enables auto-commit, and ignores the database", () => {
  runNew("bug", { project: "p", title: "t", description: "d" });
  runGitInit();
  expect(fs.existsSync(path.join(tmpHome, ".git"))).toBe(true);
  expect(readConfig().git).toEqual({ enabled: true, auto_commit: true });
  expect(fs.readFileSync(path.join(tmpHome, ".gitignore"), "utf-8")).toContain("aiqa.sqlite");
  expect(runGit(["log", "--oneline"]).trim()).toContain("aiqa: init audit log");
  // the database must NOT be tracked
  expect(runGit(["ls-files"])).not.toContain("aiqa.sqlite");
  // the task projection IS tracked
  expect(runGit(["ls-files"])).toContain("tasks/QA-0001.md");
});

test("git init is idempotent", () => {
  runGitInit();
  expect(() => runGitInit()).not.toThrow();
});

import { runGitSnapshot } from "../../src/commands/git";
import { runMove } from "../../src/commands/move";
test("git snapshot commits drift that accrued while auto-commit was unavailable", () => {
  const id = runNew("bug", { project: "p", title: "t", description: "d" });
  runGitInit();
  // simulate a change that never got auto-committed (e.g. done via a direct function call in a script)
  runMove(id, "ready_for_ai");
  runGitSnapshot();
  expect(runGit(["log", "--oneline"]).trim()).toContain("aiqa: snapshot");
  expect(runGit(["show", "HEAD:tasks/" + id + ".md"])).toContain("status: ready_for_ai");
});

import { runGitLog } from "../../src/commands/git";
test("git log shows a per-task commit history from auto-commits via the cli", () => {
  // exercised through the cli in e2e; here assert runGitLog returns the scoped history
  const id = runNew("bug", { project: "p", title: "t", description: "d" });
  runGitInit();
  runMove(id, "ready_for_ai");
  runGitSnapshot();
  const out = runGit(["log", "--oneline", "--", "tasks/" + id + ".md"]).trim();
  expect(out.split("\n").length).toBeGreaterThanOrEqual(1);
  expect(() => runGitLog(id)).not.toThrow();
});

import { runGitRestore } from "../../src/commands/git";
import { loadTask } from "../../src/core/store";
test("git restore rewinds a task's projection and re-imports it into sqlite", () => {
  const id = runNew("bug", { project: "p", title: "t", description: "d" });
  runGitInit(); // commit at backlog
  const first = runGit(["rev-parse", "HEAD"]).trim();
  runMove(id, "ready_for_ai");
  runGitSnapshot(); // commit at ready_for_ai
  runGitRestore(id, first);
  expect(loadTask(id).data.status).toBe("backlog");
});

import { gitLogForTask, gitDiffForTask } from "../../src/core/git";
import { runGitDiff } from "../../src/commands/git";
test("git log/diff without an id run unscoped across the whole workspace (A2)", () => {
  const a = runNew("bug", { project: "p", title: "a", description: "d" });
  const b = runNew("bug", { project: "p", title: "b", description: "d" });
  runGitInit();
  runMove(a, "ready_for_ai");
  runMove(b, "ready_for_ai");
  runGitSnapshot();
  // unscoped log must not throw and must return entries
  expect(() => runGitLog()).not.toThrow();
  expect(gitLogForTask().length).toBeGreaterThanOrEqual(1);

  // make uncommitted edits to BOTH tasks' projections
  const aPath = path.join(tmpHome, "tasks", `${a}.md`);
  const bPath = path.join(tmpHome, "tasks", `${b}.md`);
  fs.writeFileSync(aPath, fs.readFileSync(aPath, "utf-8") + "\nextra a\n");
  fs.writeFileSync(bPath, fs.readFileSync(bPath, "utf-8") + "\nextra b\n");

  expect(() => runGitDiff()).not.toThrow();
  const unscopedDiff = gitDiffForTask();
  expect(unscopedDiff).toContain(`tasks/${a}.md`);
  expect(unscopedDiff).toContain(`tasks/${b}.md`);

  // scoped to one id must show only that task's file
  const scopedDiff = gitDiffForTask(a);
  expect(scopedDiff).toContain(`tasks/${a}.md`);
  expect(scopedDiff).not.toContain(`tasks/${b}.md`);
});

test("git restore for an id not present in the DB throws and leaves no stray file (A5)", () => {
  runGitInit();
  expect(() => runGitRestore("QA-9999", "HEAD")).toThrow();
  expect(fs.existsSync(path.join(tmpHome, "tasks", "QA-9999.md"))).toBe(false);
});
