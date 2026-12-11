import fs from "node:fs";
import crypto from "node:crypto";
import { mutationLockPath } from "./paths";

// Total time a contending acquirer waits for a live lock holder before surfacing a retryable error.
// Overridable via env so tests exercise contention in ms, not seconds — same env-driven test seam
// withGitLock already used (AIQA_GIT_LOCK_WAIT_MS). Read fresh on every call (not cached at module
// load) so tests can flip the env var per-test after the module is loaded.
function lockWaitMs(): number {
  return Number(process.env.AIQA_GIT_LOCK_WAIT_MS) || 10_000;
}
// shortcut: the contention wait uses Bun.sleepSync, so a contended acquire blocks the whole event
// loop (the server's too) for up to lockWaitMs() (10 s default); upgrade to an async lock API for
// all callers if server latency under cross-process contention matters.
// shortcut: the lock is not re-entrant. A nested acquire of the same path in one process spins until
// the deadline and throws the "busy" error. No in-process holder check, because tests simulate a
// foreign holder by taking the lock in-process; add one when no test relies on that.
const LOCK_POLL_MS = 50;       // backoff between acquire attempts
const LOCK_STALE_MS = 60_000;  // a lock file older than this is a CANDIDATE for reclaim — see below

// Parses the PID a lock file's content claims to be held by (written as `${pid} ${timestamp}\n`).
// Returns null if the file can't be read or its first token isn't a positive integer — callers must
// treat null conservatively (do NOT reclaim): an unparseable/unreadable lock is exactly the ambiguous
// case where we cannot prove the holder is dead, so we prefer waiting/retrying over risking a wrongly
// reclaimed live lock.
function readLockHolderPid(lockPath: string): number | null {
  let content: string;
  try {
    content = fs.readFileSync(lockPath, "utf-8");
  } catch {
    return null; // holder released (or lock vanished) between EEXIST and this read
  }
  const pid = Number(content.trim().split(/\s+/)[0]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// Liveness check for the age-based stale-reclaim gate below. A lock merely being OLD does not mean
// its holder is gone — a holder can be legitimately slow (GC pause, disk contention) and still be
// running past LOCK_STALE_MS. Reclaiming in that case breaks mutual exclusion: the slow holder's own
// `finally` will still try to remove "its" lock file later and can delete the new holder's lock out
// from under it. So age alone is only a CANDIDATE signal; we additionally require proof the holder
// process is actually dead via `process.kill(pid, 0)`:
//   - no throw            -> pid exists and we can signal it -> alive
//   - throws ESRCH         -> no such process -> dead, safe to reclaim
//   - throws EPERM         -> pid exists but owned by another user -> alive, do NOT reclaim
//   - throws anything else -> can't prove death -> be conservative, treat as alive
function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    return true; // EPERM (alive, different owner) or anything unexpected: conservative -> alive
  }
}

// Publish a fully written candidate atomically, and serialize stale-lock observations and removal.
export function withFileLock<T>(lockPath: string, fn: () => T, label = "the lock", busyMessage?: string): T {
  const waitMs = lockWaitMs();
  const deadline = Date.now() + waitMs;
  let ourToken: string;
  for (;;) {
    const candidate = `${lockPath}.candidate-${crypto.randomUUID()}`;
    try {
      ourToken = `${process.pid} ${Date.now()}`;
      fs.writeFileSync(candidate, `${ourToken}\n`, { flag: "wx", mode: 0o600 });
      fs.linkSync(candidate, lockPath);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      // Lock is held (or is crash debris). Decide whether it looks stale AND is confirmed abandoned
      // (holder PID is dead), then reclaim it ATOMICALLY.
      const recoveryPath = `${lockPath}.reclaim`;
      let recoveryOwned = false;
      try {
        fs.mkdirSync(recoveryPath);
        recoveryOwned = true;
        const agedEnough = Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
        if (agedEnough) {
          const holderPid = readLockHolderPid(lockPath);
          if (holderPid !== null && !isProcessAlive(holderPid)) {
            fs.unlinkSync(lockPath);
            continue;
          }
        }
      } catch (reclaimErr) {
        const code = (reclaimErr as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "EEXIST") throw reclaimErr;
      } finally {
        // A crashed recovery leaves this guard behind and fails closed until an operator removes it.
        if (recoveryOwned) fs.rmdirSync(recoveryPath);
      }
      if (Date.now() >= deadline) {
        if (busyMessage) throw new Error(busyMessage, { cause: err });
        throw new Error(`Could not acquire ${label} at ${lockPath} within ${waitMs}ms — another aiqa process is using it. Retry; if no aiqa process is running, remove the lock file and the recovery directory ${recoveryPath} if it exists (README, "Lock recovery").`, { cause: err });
      }
      Bun.sleepSync(LOCK_POLL_MS);
    } finally {
      fs.rmSync(candidate, { force: true });
    }
  }
  try {
    return fn();
  } finally {
    // Ownership-safe release: only remove the file at lockPath if it still contains the exact token
    // we wrote when we acquired it. Under extreme holder delay another process could have judged OUR
    // lock stale, confirmed (wrongly or rightly) liveness, and reclaimed it — in which case a NEW
    // holder's token now lives at this path, and blindly rmSync-ing here would delete THEIR lock,
    // reopening the exact mutual-exclusion break this whole liveness check exists to close. If the
    // content doesn't match, someone else owns the path now; leave it alone.
    try {
      const current = fs.readFileSync(lockPath, "utf-8");
      if (current.startsWith(ourToken)) fs.rmSync(lockPath, { force: true });
    } catch { /* already gone or unreadable — nothing for us to clean up */ }
  }
}

// Serializes the whole logical read-modify-write of a mutating command function (loadTask -> edit ->
// updateTask, across two separate DB connections) across CLI and server processes, so two concurrent
// writers cannot lose each other's update. Released BEFORE the caller's autoCommit acquires the git lock, so the two workspace locks never nest.
export function withMutationLock<T>(fn: () => T): T {
  return withFileLock(mutationLockPath(), fn);
}
