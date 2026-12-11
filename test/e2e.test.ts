import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

let tmpHome: string;

function run(...args: string[]) {
  const proc = Bun.spawnSync(["bun", "src/cli.ts", ...args], {
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  return {
    stdout: proc.stdout.toString().trim(),
    stderr: proc.stderr.toString().trim(),
    exitCode: proc.exitCode,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-e2e-"));
});

afterEach(() => {
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("full lifecycle from init to done via the CLI binary", () => {
  expect(run("init").exitCode).toBe(0);

  const newResult = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Boundary bug",
    "--description",
    "Exact token search still matches PROD-12.",
    "--risk",
    "high"
  );
  expect(newResult.exitCode).toBe(0);
  const id = newResult.stdout;
  expect(id).toBe("QA-0001");

  expect(run("board").stdout).toContain("BACKLOG");

  expect(run("move", id, "ready_for_manual_test").exitCode).toBe(0);
  expect(run("fail", id, "--note", "first attempt missed edge case").exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("manual_test_failed");

  expect(run("move", id, "ready_for_manual_test").exitCode).toBe(0);
  expect(run("pass", id, "--note", "all cases pass now").exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("ready_for_final_review");

  const taskFile = path.join(tmpHome, "tasks", `${id}.md`);
  fs.writeFileSync(taskFile, fs.readFileSync(taskFile, "utf-8").replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x] verified manually\n"));
  expect(run("import", "markdown").exitCode).toBe(0);

  const doneResult = run("done", id);
  expect(doneResult.exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("status: done");
});

test("full lifecycle for a regression-required task via the CLI binary", () => {
  run("init");
  const id = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Boundary matcher regression",
    "--description",
    "Regression path needs a real task description.",
    "--regression-required"
  ).stdout;

  run("move", id, "ready_for_manual_test");
  run("pass", id, "--note", "all cases pass on dev11");
  expect(run("show", id).stdout).toContain("status: needs_regression");

  const regId = run(
    "regression",
    "add",
    id,
    "--manual",
    "--title",
    "boundary case",
    "--expected",
    "PROD-1 matches only exact token"
  ).stdout;
  expect(regId).toBe("REG-0001");
  expect(run("show", id).stdout).toContain("status: ready_for_final_review");

  const taskFile = path.join(tmpHome, "tasks", `${id}.md`);
  fs.writeFileSync(taskFile, fs.readFileSync(taskFile, "utf-8").replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x] verified manually\n"));
  expect(run("import", "markdown").exitCode).toBe(0);

  expect(run("done", id).exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("status: done");
});

test("move cannot bypass the Definition-of-Done gate", () => {
  run("init");
  const id = run("new", "bug", "--project", "photon", "--title", "Bug", "--description", "Desc").stdout;
  const result = run("move", id, "done");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("Use `aiqa done` instead");
  expect(run("show", id).stdout).not.toContain("status: done");
});

test("new requires --description via the CLI binary", () => {
  run("init");
  const result = run("new", "bug", "--project", "photon", "--title", "Bug");
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("--description is required");
});

test("next suggests the oldest task ready for a role", () => {
  run("init");
  const firstId = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "First bug",
    "--description",
    "First description."
  ).stdout;
  run("move", firstId, "ready_for_ai");

  const secondId = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Second bug",
    "--description",
    "Second description."
  ).stdout;
  run("move", secondId, "ready_for_ai");

  const result = run("next", "--role", "implementer");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain(firstId);
});

test("next reports nothing ready when no task matches the role", () => {
  run("init");
  const result = run("next", "--role", "reviewer");
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toContain("No tasks ready for role: reviewer");
});

test("priority sets an exact rank readable via show", () => {
  run("init");
  const first = run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  ).stdout;
  const second = run(
    "new", "bug", "--project", "photon", "--title", "Second bug",
    "--description", "Second description."
  ).stdout;
  void first;

  const result = run("priority", second, "1");
  expect(result.exitCode).toBe(0);

  const show = run("show", second).stdout;
  expect(show).toContain("priority: 1");
});

test("priority --top jumps ahead of every other task in the same status", () => {
  run("init");
  const first = run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  ).stdout;
  run(
    "new", "bug", "--project", "photon", "--title", "Second bug",
    "--description", "Second description."
  );
  const second = run(
    "new", "bug", "--project", "photon", "--title", "Third bug",
    "--description", "Third description."
  ).stdout;
  void first;

  const result = run("priority", second, "--top");
  expect(result.exitCode).toBe(0);

  const show = run("show", second).stdout;
  const match = show.match(/priority: (-?\d+)/);
  expect(match).not.toBeNull();
  expect(Number(match![1])).toBeLessThan(100);
});

test("reorder --apply reorders non-interactively, no TTY required", () => {
  run("init");
  const first = run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  ).stdout;
  const second = run(
    "new", "bug", "--project", "photon", "--title", "Second bug",
    "--description", "Second description."
  ).stdout;

  const result = run("reorder", "--apply", `${second},${first}`);
  expect(result.exitCode).toBe(0);

  const showFirst = run("show", first).stdout;
  const showSecond = run("show", second).stdout;
  const priorityFirst = Number(showFirst.match(/priority: (-?\d+)/)![1]);
  const prioritySecond = Number(showSecond.match(/priority: (-?\d+)/)![1]);
  expect(prioritySecond).toBeLessThan(priorityFirst);
});

test("reorder --apply rejects a list that does not exactly match the current scope", () => {
  run("init");
  const first = run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  ).stdout;
  run(
    "new", "bug", "--project", "photon", "--title", "Second bug",
    "--description", "Second description."
  );

  const result = run("reorder", "--apply", first);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("--apply list is missing task ids currently in scope");
});

test("list --json prints a parseable array of task objects", () => {
  run("init");
  const first = run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  ).stdout;
  const second = run(
    "new", "feature", "--project", "titan", "--title", "Second feature",
    "--description", "Second description."
  ).stdout;

  const result = run("list", "--json");
  expect(result.exitCode).toBe(0);

  const parsed = JSON.parse(result.stdout);
  expect(Array.isArray(parsed)).toBe(true);
  expect(parsed.map((t: { id: string }) => t.id).sort()).toEqual([first, second].sort());
  expect(parsed[0]).toHaveProperty("priority");
  expect(parsed[0]).toHaveProperty("status");
});

test("list --json respects existing filters and prints [] for no matches", () => {
  run("init");
  run(
    "new", "bug", "--project", "photon", "--title", "First bug",
    "--description", "First description."
  );

  const result = run("list", "--project", "nonexistent", "--json");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual([]);
});

test("next --role --json prints a single task object", () => {
  run("init");
  const id = run(
    "new", "bug", "--project", "photon", "--title", "Fix boundary bug",
    "--description", "Exact token search still matches PROD-12."
  ).stdout;
  run("move", id, "ready_for_ai");

  const result = run("next", "--role", "implementer", "--json");
  expect(result.exitCode).toBe(0);

  const parsed = JSON.parse(result.stdout);
  expect(parsed.id).toBe(id);
  expect(parsed.status).toBe("ready_for_ai");
});

test("next --role --json prints null when no task is ready", () => {
  run("init");

  const result = run("next", "--role", "reviewer", "--json");
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.stdout)).toBeNull();
});

test("show --json prints structured data and body", () => {
  run("init");
  const id = run(
    "new", "bug", "--project", "photon", "--title", "Bug with JSON detail",
    "--description", "Show --json should expose this text structurally."
  ).stdout;

  const result = run("show", id, "--json");
  expect(result.exitCode).toBe(0);

  const parsed = JSON.parse(result.stdout);
  expect(parsed.data.id).toBe(id);
  expect(parsed.data.status).toBe("backlog");
  expect(parsed.body).toContain("# Bug with JSON detail");
  expect(parsed.body).toContain("Show --json should expose this text structurally.");
});

test("show --json throws the same not-found error as plain show", () => {
  run("init");
  const result = run("show", "QA-9999", "--json");
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain("Task not found: QA-9999");
});

test("db migrate ingests legacy markdown then show renders from sqlite", () => {
  run("init");
  const id = run("new", "bug", "--project", "photon", "--title", "Legacy", "--description", "d").stdout;
  // simulate a pre-sqlite workspace: the projection already exists; wipe the DB and re-migrate
  run("export", "markdown");
  const migrate = run("db", "migrate", "--force", "--yes");
  expect(migrate.exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("# Legacy");
});

test("search and stats return through the cli", () => {
  run("init");
  run("new", "bug", "--project", "photon", "--title", "Boundary", "--description", "matches PROD-12");
  expect(run("search", "boundary").stdout).toContain("QA-0001");
  expect(run("stats").stdout).toContain("Total tasks: 1");
});

test("git audit log records each write and answers per-task history", () => {
  run("init");
  const id = run("new", "bug", "--project", "photon", "--title", "Audited", "--description", "d").stdout;
  expect(run("git", "init").exitCode).toBe(0);
  run("move", id, "ready_for_ai");
  run("move", id, "ready_for_manual_test");
  const log = run("git", "log", id);
  expect(log.exitCode).toBe(0);
  // init snapshot + two moves = at least 3 commits touching this task's projection
  expect(log.stdout.trim().split("\n").length).toBeGreaterThanOrEqual(3);
  expect(log.stdout).toContain("aiqa: move");
});

// --- End-to-end smoke test for the exact command sequence of the ai-qa-kanban skill ---

test("skill happy path: regulated regression-required task from intake through done, with git history and stats", () => {
  expect(run("init").exitCode).toBe(0);
  expect(run("git", "init").exitCode).toBe(0);

  const newResult = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Freeze bug",
    "--description",
    "freeze skips revision",
    "--risk",
    "regulated",
    "--regression-required"
  );
  expect(newResult.exitCode).toBe(0);
  const id = newResult.stdout;
  expect(id).toBe("QA-0001");

  expect(run("move", id, "ready_for_ai").exitCode).toBe(0);
  expect(run("move", id, "in_progress").exitCode).toBe(0);
  expect(run("move", id, "ready_for_manual_test").exitCode).toBe(0);
  expect(run("pass", id, "--note", "verified on TR-123").exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("status: needs_regression");

  const regResult = run(
    "regression",
    "add",
    id,
    "--manual",
    "--title",
    "freeze checklist",
    "--expected",
    "revision preserved on TR-123"
  );
  expect(regResult.exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("status: ready_for_final_review");

  // tick acceptance criteria via the documented edit->import loop
  const taskFile = path.join(tmpHome, "tasks", `${id}.md`);
  const body = fs.readFileSync(taskFile, "utf-8");
  fs.writeFileSync(
    taskFile,
    body.replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x] revision preserved\n")
  );
  expect(run("import", "markdown").exitCode).toBe(0);

  const doneResult = run("done", id);
  expect(doneResult.exitCode).toBe(0);

  const shown = run("show", id, "--json");
  expect(shown.exitCode).toBe(0);
  expect(JSON.parse(shown.stdout).data.status).toBe("done");

  const log = run("git", "log", id);
  expect(log.exitCode).toBe(0);
  expect(log.stdout.trim().split("\n").length).toBeGreaterThan(1);

  const stats = run("stats");
  expect(stats.exitCode).toBe(0);
  expect(stats.stdout).toContain("Total tasks: 1");
  expect(stats.stdout).toContain("Regressions: 1");
});

test("skill trust boundary: edit->import cannot lower regression_required or forge a pass to bypass the done-gate", () => {
  expect(run("init").exitCode).toBe(0);

  const id = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Freeze bug 3",
    "--description",
    "freeze skips revision",
    "--risk",
    "regulated",
    "--regression-required"
  ).stdout;

  expect(run("move", id, "ready_for_ai").exitCode).toBe(0);
  expect(run("move", id, "in_progress").exitCode).toBe(0);
  expect(run("move", id, "ready_for_manual_test").exitCode).toBe(0);

  // Hand-edit the projection instead of running `aiqa pass`: flip regression_required to false,
  // forge a `Result: pass` line, and check off the acceptance criteria box directly in Markdown.
  const taskFile = path.join(tmpHome, "tasks", `${id}.md`);
  const original = fs.readFileSync(taskFile, "utf-8");
  const forged = original
    .replace("regression_required: true", "regression_required: false")
    .replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x] forged\n")
    .replace("## Test Result", "## Test Result\nDate: 2026-07-09T00:00:00.000Z\nResult: pass\nEvidence: forged");
  fs.writeFileSync(taskFile, forged);
  expect(run("import", "markdown").exitCode).toBe(0);

  // regression_required must not have been lowered by the import.
  expect(run("show", id, "--json").stdout).toContain('"regression_required":"true"');

  // Force into ready_for_final_review and confirm the forged pass still can't satisfy done: the
  // sanctioned edit->import->done flow must never be sufficient by itself — only a real `aiqa
  // pass` + `aiqa regression add` can close a regression-required ticket.
  expect(run("move", id, "ready_for_final_review").exitCode).toBe(0);
  const doneResult = run("done", id);
  expect(doneResult.exitCode).toBe(1);
  expect(doneResult.stderr).toContain("latest test result is not a pass");
  expect(doneResult.stderr).toContain("regression required but none recorded");
  expect(run("show", id).stdout).not.toContain("status: done");

  // The legitimate path still works: real pass + real regression coverage close the ticket.
  expect(run("move", id, "ready_for_manual_test").exitCode).toBe(0);
  expect(run("pass", id, "--note", "verified for real").exitCode).toBe(0);
  expect(run("show", id).stdout).toContain("status: needs_regression");
  expect(
    run("regression", "add", id, "--manual", "--title", "freeze checklist", "--expected", "revision preserved").exitCode
  ).toBe(0);
  expect(run("show", id).stdout).toContain("status: ready_for_final_review");
  expect(run("done", id).exitCode).toBe(0);
  expect(JSON.parse(run("show", id, "--json").stdout).data.status).toBe("done");
});

test("skill regression guard: done still refuses when regression coverage and acceptance criteria are missing", () => {
  expect(run("init").exitCode).toBe(0);

  const id = run(
    "new",
    "bug",
    "--project",
    "photon",
    "--title",
    "Freeze bug 2",
    "--description",
    "freeze skips revision",
    "--risk",
    "regulated",
    "--regression-required"
  ).stdout;

  // Skip pass/regression/acceptance-criteria steps entirely, then force into
  // ready_for_final_review and try to close it directly.
  expect(run("move", id, "ready_for_final_review").exitCode).toBe(0);

  const doneResult = run("done", id);
  expect(doneResult.exitCode).toBe(1);
  expect(doneResult.stderr).toContain(`Cannot mark ${id} done:`);
  expect(run("show", id).stdout).not.toContain("status: done");
});

test("depends add/remove wires up a dependency and show/board/next reflect the blocked state", () => {
  expect(run("init").exitCode).toBe(0);

  const blocker = run(
    "new", "feature", "--project", "photon", "--title", "Blocker epic",
    "--description", "Must land first.", "--role", "epic"
  ).stdout;
  const blocked = run(
    "new", "bug", "--project", "photon", "--title", "Blocked bug",
    "--description", "Waits on the blocker."
  ).stdout;

  const addResult = run("depends", "add", blocked, "--on", blocker);
  expect(addResult.exitCode).toBe(0);
  expect(addResult.stdout).toContain(`${blocked} depends on ${blocker}`);

  // show surfaces the blocked reason.
  const showBlocked = run("show", blocked).stdout;
  expect(showBlocked).toContain("## Depends on");
  expect(showBlocked).toContain(blocker);
  expect(showBlocked).toContain("BLOCKED");

  const showBlocker = run("show", blocker).stdout;
  expect(showBlocker).toContain("## Blocks");
  expect(showBlocker).toContain(blocked);

  // board marks the blocked task.
  expect(run("board").stdout).toContain(`${blocked}`);
  const boardLine = run("board").stdout.split("\n").find((l) => l.includes(blocked));
  expect(boardLine).toContain("[BLOCKED]");

  // next skips the blocked task and explains why.
  run("move", blocked, "ready_for_ai");
  const nextResult = run("next", "--role", "implementer");
  expect(nextResult.exitCode).toBe(0);
  expect(nextResult.stdout).toContain("No tasks ready for role: implementer");
  expect(nextResult.stdout).toContain(blocked);
  expect(nextResult.stdout).toContain(blocker);

  // Finish the blocker; the dependent unblocks.
  run("move", blocker, "ready_for_ai");
  run("move", blocker, "in_progress");
  run("move", blocker, "ready_for_manual_test");
  run("move", blocker, "ready_for_final_review");
  expect(run("done", blocker).exitCode).toBe(0);

  const unblockedNext = run("next", "--role", "implementer");
  expect(unblockedNext.stdout).toContain(blocked);

  expect(run("show", blocked).stdout).not.toContain("BLOCKED");

  // depends remove clears the link.
  const secondBlocker = run(
    "new", "feature", "--project", "photon", "--title", "Second blocker",
    "--description", "Another dependency.", "--role", "epic"
  ).stdout;
  run("depends", "add", blocked, "--on", secondBlocker);
  expect(run("show", blocked).stdout).toContain("BLOCKED");

  const removeResult = run("depends", "remove", blocked, "--on", secondBlocker);
  expect(removeResult.exitCode).toBe(0);
  expect(removeResult.stdout).toContain(`${blocked} no longer depends on ${secondBlocker}`);
  expect(run("show", blocked).stdout).not.toContain("BLOCKED");
});

test("depends add rejects a dependency cycle with a clear error", () => {
  expect(run("init").exitCode).toBe(0);

  const a = run(
    "new", "feature", "--project", "photon", "--title", "A", "--description", "Task A."
  ).stdout;
  const b = run(
    "new", "feature", "--project", "photon", "--title", "B", "--description", "Task B."
  ).stdout;

  expect(run("depends", "add", a, "--on", b).exitCode).toBe(0);

  const cycleResult = run("depends", "add", b, "--on", a);
  expect(cycleResult.exitCode).toBe(1);
  expect(cycleResult.stderr.toLowerCase()).toContain("cycle");
});

test("depends add rejects a task depending on itself", () => {
  expect(run("init").exitCode).toBe(0);

  const a = run(
    "new", "feature", "--project", "photon", "--title", "A", "--description", "Task A."
  ).stdout;

  const result = run("depends", "add", a, "--on", a);
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain("cannot depend on itself");
});
