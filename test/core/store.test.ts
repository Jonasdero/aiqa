import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask, createRegression, exportAllProjections, exportStaleProjections, isVerificationRunStale, type VerificationRunRecord } from "../../src/core/store";
import { taskFilePath, nowIso } from "../../src/core/task";
import { regressionsDir } from "../../src/core/paths";
import { runGitInit } from "../../src/commands/git";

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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-store-stale-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("exportStaleProjections does not rewrite a task projection whose file mtime is already current", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const file = taskFilePath(id);
  const before = fs.statSync(file).mtimeMs;

  exportStaleProjections();

  const after = fs.statSync(file).mtimeMs;
  expect(after).toBe(before);
});

test("exportStaleProjections exports a task projection file that is missing", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const file = taskFilePath(id);
  fs.rmSync(file, { force: true });
  expect(fs.existsSync(file)).toBe(false);

  exportStaleProjections();

  expect(fs.existsSync(file)).toBe(true);
  expect(fs.readFileSync(file, "utf8")).toContain(`id: ${id}`);
});

test("exportStaleProjections re-exports a task projection file that predates the row's updated_at", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const file = taskFilePath(id);
  // Simulate a crash-left-stale projection: file mtime far in the past, updated_at (DB) unchanged
  // relative to now -- exactly the shape a crash between DB commit and projection write leaves.
  fs.writeFileSync(file, "stale garbage content that must be replaced");
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(file, old, old);

  exportStaleProjections();

  const content = fs.readFileSync(file, "utf8");
  expect(content).not.toBe("stale garbage content that must be replaced");
  expect(content).toContain(`id: ${id}`);
});

test("exportStaleProjections re-exports a regression projection file that predates its created_at", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const regId = createRegression(id, { mode: "manual", command: "", expected: "", title: "R", created_at: nowIso() }, null);
  const file = path.join(regressionsDir(), `${regId}.md`);
  fs.writeFileSync(file, "stale garbage content that must be replaced");
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(file, old, old);

  exportStaleProjections();

  const content = fs.readFileSync(file, "utf8");
  expect(content).not.toBe("stale garbage content that must be replaced");
  expect(content).toContain(`id: ${regId}`);
});

test("exportAllProjections still unconditionally rewrites every task projection even when all files are already fresh", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const file = taskFilePath(id);
  const before = fs.statSync(file).mtimeMs;

  // Force the filesystem mtime clock forward enough to be observable, then rewrite via the
  // unconditional path -- exportAllProjections must always rewrite, never skip.
  fs.utimesSync(file, new Date(before - 5000), new Date(before - 5000));
  const backdated = fs.statSync(file).mtimeMs;

  exportAllProjections();

  const after = fs.statSync(file).mtimeMs;
  expect(after).not.toBe(backdated);
});

// --- Task 3: isVerificationRunStale(run, resolvedHead) -------------------------------------------

function fakeRun(commitHash: string): VerificationRunRecord {
  return { id: "VR-0001", taskId: "QA-0001", command: "bun test", exitCode: 0, output: "", commitHash, createdAt: nowIso(), actor: null, trusted: false };
}

test("isVerificationRunStale uses the passed-in resolvedHead instead of resolving HEAD itself", () => {
  createTask(base(), "# T\n", { type: "bug" });
  runGitInit(); // a git repo must exist, or isCurrentHead short-circuits to "fresh" regardless of resolvedHead
  const run = fakeRun("abc123");
  expect(isVerificationRunStale(run, "abc123")).toBe(false); // matches -> fresh
  expect(isVerificationRunStale(run, "def456")).toBe(true); // doesn't match -> stale
});
