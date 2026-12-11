import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { createTask, loadTask, updateTask, VersionConflictError } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { withMutationLock } from "../../src/core/lock";
import { mutationLockPath } from "../../src/core/paths";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-conc-")); process.env.AIQA_HOME = tmpHome;
  process.env.AIQA_GIT_LOCK_WAIT_MS = "2000"; });
afterEach(() => { delete process.env.AIQA_HOME; delete process.env.AIQA_GIT_LOCK_WAIT_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true }); });

// The genuine lost-update path is CROSS-PROCESS (a single Bun process runs command functions
// synchronously and cannot interleave two of them). CLI syntax is positional: `aiqa comment <id> <text...>`
// (cli.ts: runComment(id, rest.join(" "))). Two overlapping OS processes each do loadTask -> append ->
// updateTask; without the shared lock the second updateTask overwrites the first's body (one comment lost).
function commentCLI(home: string, id: string, text: string) {
  return Bun.spawn(["bun", "run", "src/cli.ts", "comment", id, text],
    { env: { ...process.env, AIQA_HOME: home }, stdout: "pipe", stderr: "pipe" });
}
// `aiqa regression add <id> --manual --title <t>` (cli.ts: runRegressionAdd(taskId, flags)).
// runRegressionAdd does loadTask(status) -> createRegression -> loadTask(body) -> append `## Regression` -> updateTask,
// so its body write races the SAME way a comment does; without the shared lock one clobbers the other.
function regressionAddCLI(home: string, id: string, title: string) {
  return Bun.spawn(["bun", "run", "src/cli.ts", "regression", "add", id, "--manual", "--title", title],
    { env: { ...process.env, AIQA_HOME: home }, stdout: "pipe", stderr: "pipe" });
}
// `aiqa reorder --apply <id,id,...>` (cli.ts: runReorderApply(requestedIds, filters)) — the non-interactive
// path, wrapped fully in withMutationLock. It reorderTasks(...) => `UPDATE tasks SET priority=... WHERE id=...`.
function reorderApplyCLI(home: string, order: string) {
  return Bun.spawn(["bun", "run", "src/cli.ts", "reorder", "--apply", order],
    { env: { ...process.env, AIQA_HOME: home }, stdout: "pipe", stderr: "pipe" });
}
// `aiqa priority <id> --top` (cli.ts: runPriority) does loadTask (reads the WHOLE row incl priority) ->
// updateTask (writes the whole row back incl the read-time priority). If a reorder lands between its read
// and write, the locked write silently restores the stale priority — the reorder race. The shared lock
// serializes them so neither the reorder's ordering nor the priority write is lost.
function priorityTopCLI(home: string, id: string) {
  return Bun.spawn(["bun", "run", "src/cli.ts", "priority", id, "--top"],
    { env: { ...process.env, AIQA_HOME: home }, stdout: "pipe", stderr: "pipe" });
}

test("two concurrent CLI comments on one task both survive (no last-write-wins)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const a = commentCLI(tmpHome, id, "alpha comment");
  const b = commentCLI(tmpHome, id, "bravo comment");
  expect(await a.exited).toBe(0);
  expect(await b.exited).toBe(0);
  const { body } = loadTask(id);
  expect(body).toContain("alpha comment");
  expect(body).toContain("bravo comment"); // a lost-update bug drops one of these
});

test("concurrent CLI regression-add + comment on one task both survive", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const reg = regressionAddCLI(tmpHome, id, "flaky-login regression");
  const cmt = commentCLI(tmpHome, id, "charlie comment");
  expect(await reg.exited).toBe(0);
  expect(await cmt.exited).toBe(0);
  const { body } = loadTask(id);
  expect(body).toContain("## Regression");
  expect(body).toMatch(/REG-\d{4,}/);       // the regression link survives
  expect(body).toContain("charlie comment"); // and the concurrent comment survives too
});

test("concurrent CLI reorder --apply + priority --top: neither write is lost", async () => {
  // Two tasks; reorder wants [b, a] while a concurrent `priority a --top` runs. Both mutate the
  // `priority` column: reorder via targeted UPDATEs, priority via loadTask -> updateTask (whole-row).
  // Without the shared lock, priority's whole-row write can restore a's pre-reorder priority (clobbering
  // reorder), or reorder can land after priority's read and be undone. With the lock they serialize.
  const a = createTask(base(), "# A\n", { type: "bug" });
  const b = createTask(base(), "# B\n", { type: "bug" });
  const r = reorderApplyCLI(tmpHome, `${b},${a}`);
  const p = priorityTopCLI(tmpHome, a);
  expect(await r.exited).toBe(0);
  expect(await p.exited).toBe(0);
  // b's priority is written ONLY by reorder (renumberByOrder assigns an absolute, position-based
  // value: index * step, step=10) for the requested order "b,a" -> b=10, a=20. If the lock were
  // broken and reorder's write were lost or clobbered, b would not be exactly 10.
  const finalB = loadTask(b).data.priority;
  expect(finalB).toBe(10);
  // a's priority is written by BOTH commands. The shared lock fully serializes the two CLI
  // processes (one exits entirely before the other starts), so there are exactly two legitimate
  // final values for a depending on which command finished last:
  //   - reorder finished last  -> a = 20 (position-based slot 2 of "b,a")
  //   - priority --top finished last -> a = min(bucket) - 1, where bucket is every other
  //     same-status task's priority at query time; here bucket = [b], and b is already 10
  //     (reorder ran first), so a = 10 - 1 = 9
  // Any other value -- e.g. the untouched original default of 100 -- would mean one command's
  // effect was silently dropped, or priority's read raced a torn/stale value.
  const finalA = loadTask(a).data.priority;
  expect([9, 20]).toContain(finalA);
});

// Phase 4: this test proves "stale reader defends against a lock-bypassing/future non-locked
// writer", NOT "the lock failed to serialize" -- the mutation lock still fully serializes both
// real CLI invocations above (and everywhere else). Here there is only ONE real concurrent writer
// (the spawned CLI subprocess); our own test process holds a version read from BEFORE that write
// and then attempts its own updateTask() with that now-stale version, proving the CAS layer
// independently defends the same invariant the lock already defends, rather than relying solely
// on the lock.
test("a writer holding a version read before a concurrent CLI write is rejected with VersionConflictError when it writes with the stale version, and the CLI's write survives", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const stale = loadTask(id); // version 1, read before the concurrent CLI write below
  const c = commentCLI(tmpHome, id, "concurrent CLI comment");
  expect(await c.exited).toBe(0);

  const afterCli = loadTask(id);
  expect(afterCli.body).toContain("concurrent CLI comment");
  expect(afterCli.data.version).toBe(2); // the CLI's real write bumped it past our stale read

  expect(() => updateTask(id, stale.data, "my stale write\n", "test", {})).toThrow(VersionConflictError);

  const final = loadTask(id);
  expect(final.body).toContain("concurrent CLI comment"); // survived
  expect(final.body).not.toContain("my stale write"); // never applied
  expect(final.data.version).toBe(2); // unchanged by the rejected stale write
});

test("a held mutation lock blocks another acquirer until released (mutual exclusion)", () => {
  createTask(base(), "# T\n", { type: "bug" });
  // Simulate another process (a CLI invocation) currently holding the workspace mutation lock by
  // creating the lock file directly — the same `.aiqa-mutation.lock` the command functions use.
  fs.writeFileSync(mutationLockPath(), `${process.pid} ${Date.now()}\n`);
  // A second acquirer must NOT be able to enter the critical section; it waits out
  // AIQA_GIT_LOCK_WAIT_MS (2000ms above) and then throws the "could not acquire" error.
  expect(() => withMutationLock(() => {})).toThrow();
  // Once the holder releases, acquisition succeeds — proving the lock is not permanently stuck.
  fs.rmSync(mutationLockPath(), { force: true });
  let ran = false;
  withMutationLock(() => { ran = true; });
  expect(ran).toBe(true);
});

// Phase 5 (docs/architecture/agent-work-ledger-plan.md Section 9): WAL mode's whole point is that
// a reader never blocks a writer (and vice versa). This holds a real in-process read transaction
// open via getDb() (BEGIN + SELECT, deliberately never committed until after the subprocess exits)
// while a real subprocess CLI write runs concurrently against the same database file -- if WAL
// were NOT in effect, the writer could hit SQLITE_BUSY (or wait out busy_timeout) against the held
// read lock; under WAL it completes immediately regardless.
test("a held in-process read transaction (via getDb()) does not block a concurrent real-subprocess CLI write under WAL", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });

  const db = getDb();
  db.exec("BEGIN;");
  db.query("SELECT * FROM tasks WHERE id = ?").get(id); // opens the read, deliberately left uncommitted

  try {
    const c = commentCLI(tmpHome, id, "wal-concurrent comment");
    const exitCode = await c.exited;
    expect(exitCode).toBe(0);
  } finally {
    db.exec("COMMIT;");
  }

  const { body } = loadTask(id);
  expect(body).toContain("wal-concurrent comment");
});
