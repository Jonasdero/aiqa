import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { execFileSync } from "node:child_process";
import { runGit, autoCommit, writeEventsJsonl, isAutoCommitEnabled } from "../src/core/git";
import { writeConfig } from "../src/core/config";
import { getDb } from "../src/core/db";
import { eventsJsonlPath, gitLockPath } from "../src/core/paths";

let tmpHome: string;
function initRepo() {
  execFileSync("git", ["-C", tmpHome, "init"]);
  execFileSync("git", ["-C", tmpHome, "config", "user.email", "aiqa@local"]);
  execFileSync("git", ["-C", tmpHome, "config", "user.name", "aiqa"]);
}
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-git-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("autoCommit is a no-op when git is disabled", () => {
  initRepo();
  writeConfig({ git: { enabled: false, auto_commit: false } });
  expect(isAutoCommitEnabled()).toBe(false);
  autoCommit("aiqa: new QA-0001"); // must not throw and must not commit
  // NB: `git log` fatals on a repo with zero commits, so assert the commit count via rev-list,
  // which prints "0" (exit 0) on an empty repo.
  expect(runGit(["rev-list", "--all", "--count"]).trim()).toBe("0");
});

test("writeEventsJsonl projects the events table one-object-per-line", () => {
  const db = getDb();
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ('t','new','QA-0001','{\"type\":\"bug\"}')").run();
  db.close();
  writeEventsJsonl();
  const lines = fs.readFileSync(eventsJsonlPath(), "utf-8").trim().split("\n");
  expect(JSON.parse(lines[0])).toEqual({ at: "t", command: "new", task_id: "QA-0001", detail: { type: "bug" } });
});

test("autoCommit commits when enabled and there are changes", () => {
  initRepo();
  writeConfig({ git: { enabled: true, auto_commit: true } });
  fs.writeFileSync(path.join(tmpHome, "tasks-note.md"), "hi\n");
  autoCommit("aiqa: new QA-0001");
  expect(runGit(["log", "--oneline"]).trim()).toContain("aiqa: new QA-0001");
});

test("a held lock blocks a concurrent autoCommit instead of interleaving", () => {
  initRepo();
  writeConfig({ git: { enabled: true, auto_commit: true } });
  process.env.AIQA_GIT_LOCK_WAIT_MS = "150"; // shrink the wait budget so contention surfaces in ms
  fs.writeFileSync(path.join(tmpHome, "tasks-note.md"), "hi\n");
  // Simulate another process holding the critical section (fresh lock, not stale).
  fs.writeFileSync(gitLockPath(), `99999 ${Date.now()}\n`, { flag: "wx" });
  const before = runGit(["rev-list", "--all", "--count"]).trim();
  // Second autoCommit must NOT proceed: it waits, then fails with a clear retryable error.
  expect(() => autoCommit("aiqa: new QA-0002")).toThrow(/Could not acquire the git audit-log lock/);
  // Nothing was committed while the lock was held — no interleaving.
  expect(runGit(["rev-list", "--all", "--count"]).trim()).toBe(before);
  // Release the lock; the same autoCommit now succeeds.
  fs.rmSync(gitLockPath(), { force: true });
  autoCommit("aiqa: new QA-0002");
  expect(runGit(["log", "--oneline"]).trim()).toContain("aiqa: new QA-0002");
  delete process.env.AIQA_GIT_LOCK_WAIT_MS;
});

test("an aged (stale) lock is reclaimed so a real writer can proceed, leaving no temp file", async () => {
  initRepo();
  writeConfig({ git: { enabled: true, auto_commit: true } });
  fs.writeFileSync(path.join(tmpHome, "tasks-note.md"), "hi\n");
  // Crash debris: a lock whose mtime is far older than the 60s staleness threshold (LOCK_STALE_MS),
  // held by a PID that is genuinely dead — spawn a real process and wait for it to exit so its PID
  // is guaranteed dead, mirroring test/core/lock.liveness.test.ts.
  const dead = Bun.spawn(["bun", "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  fs.writeFileSync(gitLockPath(), `${dead.pid} 0\n`, { flag: "wx" });
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(gitLockPath(), old, old);
  // autoCommit must ownership-safely reclaim the stale lock, then actually acquire and commit.
  autoCommit("aiqa: after-stale");
  expect(runGit(["log", "--oneline"]).trim()).toContain("aiqa: after-stale");
  // Lock released in finally, and NO ".aiqa-git.lock.stale-*" reclaim temp left behind.
  expect(fs.existsSync(gitLockPath())).toBe(false);
  const lockDir = path.dirname(gitLockPath());
  expect(fs.readdirSync(lockDir).some((f) => f.startsWith(".aiqa-git.lock.stale-"))).toBe(false);
});

test("stale-reclaim race: the losing reclaimer never clobbers the lock the winner just re-created", async () => {
  initRepo();
  writeConfig({ git: { enabled: true, auto_commit: true } });
  process.env.AIQA_GIT_LOCK_WAIT_MS = "150"; // small budget so the loser surfaces its error in ms
  fs.writeFileSync(path.join(tmpHome, "tasks-note.md"), "hi\n");
  // Crash debris both racers observe as stale, held by a PID that is genuinely dead — spawn a real
  // process and wait for it to exit so its PID is guaranteed dead.
  const dead = Bun.spawn(["bun", "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  fs.writeFileSync(gitLockPath(), `${dead.pid} 0\n`, { flag: "wx" });
  const old = new Date(Date.now() - 5 * 60_000);
  fs.utimesSync(gitLockPath(), old, old);

  // The winner reclaims the stale lock immediately before this process obtains the recovery guard.
  // The loser must inspect the lock only after obtaining that guard, and see the new live lock.
  const realMkdir = fs.mkdirSync;
  let winnerReclaimed = false;
  fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
    if (!winnerReclaimed && args[0] === `${gitLockPath()}.reclaim`) {
      winnerReclaimed = true;
      fs.rmSync(gitLockPath());
      fs.writeFileSync(gitLockPath(), `${process.pid} ${Date.now()}\n`);
    }
    return realMkdir(...args);
  }) as typeof fs.mkdirSync;

  try {
    expect(() => autoCommit("aiqa: loser")).toThrow(/Could not acquire the git audit-log lock/);
    expect(winnerReclaimed).toBe(true);
    expect(fs.readFileSync(gitLockPath(), "utf-8")).toContain(String(process.pid));
    const lockDir = path.dirname(gitLockPath());
    expect(fs.readdirSync(lockDir).some((f) => f.includes(".reclaim") || f.includes(".candidate-"))).toBe(false);
  } finally {
    fs.mkdirSync = realMkdir;
    fs.rmSync(gitLockPath(), { force: true });
    delete process.env.AIQA_GIT_LOCK_WAIT_MS;
  }
});
