import { test, expect, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { withFileLock } from "../../src/core/lock";

let tmpDir: string;
let child: ReturnType<typeof Bun.spawn> | undefined;

afterEach(() => {
  if (child) { try { child.kill(); } catch { /* already dead */ } child = undefined; }
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  delete process.env.AIQA_GIT_LOCK_WAIT_MS;
});

function agedLockPath(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-lock-liveness-"));
  return path.join(tmpDir, "some.lock");
}

function ageFile(p: string) {
  const old = new Date(Date.now() - 5 * 60_000); // 5 min, well past LOCK_STALE_MS (60s)
  fs.utimesSync(p, old, old);
}

test("a lock held by a genuinely dead process IS reclaimed promptly", async () => {
  const lockPath = agedLockPath();
  // Spawn a process that exits immediately, then wait for it to fully exit so its PID is guaranteed dead.
  const dead = Bun.spawn(["bun", "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  const deadPid = dead.pid;
  fs.writeFileSync(lockPath, `${deadPid} ${Date.now()}\n`, { flag: "wx" });
  ageFile(lockPath);

  process.env.AIQA_GIT_LOCK_WAIT_MS = "2000";
  let ran = false;
  withFileLock(lockPath, () => { ran = true; }, "the test lock");
  expect(ran).toBe(true);
  // Our own release cleaned up.
  expect(fs.existsSync(lockPath)).toBe(false);
});

test("simultaneous stale-lock recovery never overlaps critical sections", async () => {
  const lockPath = agedLockPath();
  const dead = Bun.spawn(["bun", "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  fs.writeFileSync(lockPath, `${dead.pid} 0\n`);
  ageFile(lockPath);
  const start = path.join(tmpDir, "start");
  const marker = path.join(tmpDir, "critical");
  const mod = path.resolve(import.meta.dir, "../../src/core/lock.ts");
  const code = `import fs from 'node:fs'; import { withFileLock } from ${JSON.stringify(mod)}; while (!fs.existsSync(${JSON.stringify(start)})) Bun.sleepSync(1); withFileLock(${JSON.stringify(lockPath)}, () => { const fd = fs.openSync(${JSON.stringify(marker)}, 'wx'); Bun.sleepSync(60); fs.closeSync(fd); fs.unlinkSync(${JSON.stringify(marker)}); });`;
  const children = Array.from({ length: 12 }, () => Bun.spawn(["bun", "-e", code], { stdout: "pipe", stderr: "pipe" }));
  fs.writeFileSync(start, "go");
  const results = await Promise.all(children.map(async (p) => ({ code: await p.exited, stderr: await new Response(p.stderr).text() })));
  expect(results.filter((r) => r.code !== 0)).toEqual([]);
});

test("a competing stale-lock reclaimer cannot remove a lock while recovery is underway", async () => {
  const lockPath = agedLockPath();
  const dead = Bun.spawn(["bun", "-e", "process.exit(0)"], { stdout: "ignore", stderr: "ignore" });
  await dead.exited;
  fs.writeFileSync(lockPath, `${dead.pid} 0\n`);
  ageFile(lockPath);
  fs.mkdirSync(`${lockPath}.reclaim`);
  process.env.AIQA_GIT_LOCK_WAIT_MS = "100";
  expect(() => withFileLock(lockPath, () => {}, "the test lock")).toThrow(/Could not acquire/);
  expect(fs.existsSync(lockPath)).toBe(true);
});

test("a lock held by a live-but-slow process is NOT reclaimed even past the staleness threshold", async () => {
  const lockPath = agedLockPath();
  // Spawn a real long-running child so its PID is genuinely alive for the duration of this test.
  child = Bun.spawn(["bun", "-e", "setTimeout(() => {}, 30000)"], { stdout: "ignore", stderr: "ignore" });
  const livePid = child.pid;
  fs.writeFileSync(lockPath, `${livePid} ${Date.now()}\n`, { flag: "wx" });
  ageFile(lockPath); // looks stale by age alone, but the holder is alive

  process.env.AIQA_GIT_LOCK_WAIT_MS = "200"; // small wait budget so the test fails fast, not slowly
  expect(() => withFileLock(lockPath, () => {}, "the test lock")).toThrow(/Could not acquire the test lock/);
  // The live holder's lock must survive untouched — never wrongly reclaimed.
  expect(fs.readFileSync(lockPath, "utf-8")).toContain(String(livePid));
});

test("a lock file with unparseable holder-PID content is NOT reclaimed even past the staleness threshold", () => {
  const lockPath = agedLockPath();
  fs.writeFileSync(lockPath, "not-a-pid\n", { flag: "wx" });
  ageFile(lockPath); // looks stale by age alone, but the holder PID can't be parsed

  process.env.AIQA_GIT_LOCK_WAIT_MS = "200"; // small wait budget so the test fails fast, not slowly
  expect(() => withFileLock(lockPath, () => {}, "the test lock")).toThrow(/Could not acquire the test lock/);
  // Unparseable content must survive untouched — never wrongly reclaimed.
  expect(fs.readFileSync(lockPath, "utf-8")).toContain("not-a-pid");
});

test("release is ownership-safe: a holder whose lock was legitimately reclaimed by someone else does not delete the new holder's lock", () => {
  const lockPath = agedLockPath();
  // Acquire and, from inside the critical section, simulate another process having reclaimed our
  // lock file out from under us (the extreme-delay scenario) by rewriting the path with a different
  // token before our `finally` runs.
  withFileLock(lockPath, () => {
    fs.writeFileSync(lockPath, "999999 0\n"); // pretend a new legitimate holder now owns this path
  }, "the test lock");
  // Our release must NOT have removed the new holder's lock file since its content didn't match our token.
  expect(fs.existsSync(lockPath)).toBe(true);
  expect(fs.readFileSync(lockPath, "utf-8")).toContain("999999");
});

test("a crashed recovery directory blocks the lock, and the timeout error names that directory and the README step", () => {
  const lockPath = agedLockPath();
  fs.writeFileSync(lockPath, `99999999 ${Date.now()}\n`, { flag: "wx" });
  ageFile(lockPath);
  fs.mkdirSync(`${lockPath}.reclaim`); // debris of a recovery that crashed while holding the guard

  process.env.AIQA_GIT_LOCK_WAIT_MS = "150";
  let message = "";
  try {
    withFileLock(lockPath, () => undefined, "the test lock");
  } catch (err) {
    message = (err as Error).message;
  }
  expect(message).toContain(`${lockPath}.reclaim`);
  expect(message).toContain("README");
});
