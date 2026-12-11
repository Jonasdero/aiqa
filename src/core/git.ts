import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { eventsJsonlPath, gitLockPath, workspaceRoot } from "./paths";
import { readConfig } from "./config";
import { getDb } from "./db";
import { exportStaleProjections } from "./store";
import { withFileLock } from "./lock";
import { TASK_ID_PATTERN } from "./task";
import { redactValue } from "./redact";

export function runGit(args: string[]): string {
  return execFileSync("git", ["-C", workspaceRoot(), ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

// TASK_ID_PATTERN (imported from ./task) is shared with src/server/api.ts and src/core/store.ts so
// every entry point that turns a task id into a git pathspec, filesystem path, or HTML attribute
// agrees on what's valid. COMMIT_PATTERN closes off `-`-prefixed values git would parse as flags.
const COMMIT_PATTERN = /^[0-9a-fA-F]{4,40}$|^HEAD(~\d+)?$/;

export function assertValidTaskId(id: string): void {
  if (!TASK_ID_PATTERN.test(id)) throw new Error(`Invalid task id: ${id}`);
}

export function assertValidCommit(commit: string): void {
  if (!COMMIT_PATTERN.test(commit)) throw new Error(`Invalid commit: ${commit}`);
}

// Serialize the whole export->events.jsonl->git add->git commit critical section across processes so
// two autoCommit/snapshot/init sequences can never interleave and stage a mixed projection/events
// state (Oracle Round 2, finding P1). Delegates to the generic withFileLock (src/core/lock.ts) — the
// same Oracle-hardened acquire/stale-reclaim/finally-release loop this function used to inline,
// extracted so the new workspace mutation lock (Task 4) can share it too.
export function withGitLock<T>(fn: () => T): T {
  return withFileLock(gitLockPath(), fn, "the git audit-log lock");
}

export function hasGitRepo(): boolean {
  return fs.existsSync(path.join(workspaceRoot(), ".git"));
}

// Change-scope manifests (QA-0058, src/core/scope.ts) need to diff a *task's own project repo* --
// an arbitrary filesystem path the task or its project profile points at (src/core/project.ts's
// `repo` field) -- not the aiqa audit-log repo at workspaceRoot() that every other helper in this
// file operates on. `git -C <repoPath> rev-parse --show-toplevel` doubles as both existence check
// and root-resolution: it fails cleanly (caught, returns null) for a path that doesn't exist, isn't
// a git repo, or is merely a subdirectory reference that still resolves to a real repo root above it.
export function resolveRepoRoot(repoPath: string): string | null {
  if (!repoPath || !fs.existsSync(repoPath)) return null;
  try {
    return execFileSync("git", ["-C", repoPath, "rev-parse", "--show-toplevel"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

// Runs git against an already-resolved external repo root (see resolveRepoRoot above), mirroring
// runGit's fixed-argv/no-shell-interpretation shape but parameterized on the directory instead of
// being hardcoded to workspaceRoot().
// FIX F1 (docs/architecture/agent-work-ledger-plan.md Phase 8): optional maxBuffer, since the
// default (execFileSync's inherited Node default of 1MiB) can throw ENOBUFS on a real project's
// large uncommitted diff (src/core/store.ts's currentReviewedState is the first caller that needs
// this, matching src/commands/verify.ts's defaultExec's existing explicit 64MiB precedent).
export function runGitAt(repoRoot: string, args: string[], opts?: { maxBuffer?: number }): string {
  return execFileSync("git", ["-C", repoRoot, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    ...(opts?.maxBuffer !== undefined ? { maxBuffer: opts.maxBuffer } : {}),
  });
}

// Stale-evidence detection (QA-0056, building on QA-0055's verification_runs): a recorded
// verification is only trustworthy as long as the commit it ran against is still reachable from
// HEAD. Once new commits land on top of it (or it's rebased away), the code that was actually
// exercised is no longer what HEAD contains, and the recorded pass/fail can no longer be taken at
// face value. `git merge-base --is-ancestor <commit> HEAD` is the standard git primitive for this
// (exit 0 = ancestor-or-equal, exit 1 = not an ancestor, >1 = the commit/HEAD couldn't be resolved
// at all -- e.g. a corrupt/foreign hash). We treat every non-zero exit the same way (not an
// ancestor) since in all of those cases the recorded commit can no longer be verified as part of
// current history, which is exactly the condition callers need flagged as stale.
// A missing/empty commit (no git repo at the time the evidence was recorded -- see
// currentCommitHash()'s "" fallback in commands/verify.ts) has nothing to compare against, so it
// is never flagged: "no commit was recorded" doesn't imply any ancestry claim to check.
export function isAncestorOfHead(commit: string): boolean {
  if (!commit) return true;
  if (!hasGitRepo()) return true;
  assertValidCommit(commit);
  try {
    execFileSync("git", ["-C", workspaceRoot(), "merge-base", "--is-ancestor", commit, "HEAD"], {
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

// Staleness predicate actually used by isVerificationRunStale (src/core/store.ts): per the QA-0056
// spec, evidence goes stale as soon as ANY new commit lands on top of the recorded one -- an
// ordinary fast-forward included, not just a rebase/force-push. Ancestry alone (isAncestorOfHead
// above) can't express that: an ordinary descendant commit is still a perfectly good ancestor, so
// a pure ancestry check would (wrongly) keep such evidence "fresh". Simple equality against the
// current HEAD covers both cases at once -- a fast-forward moves HEAD past the recorded commit
// (no longer equal), and a rebase/force-push drops the recorded commit from history entirely (also
// no longer equal, a fortiori not HEAD).
// `resolvedHead`, when passed, is used directly instead of spawning `git rev-parse HEAD` -- lets a
// caller checking many runs against the same HEAD (src/core/store.ts's doneProblems, aiqa show,
// aiqa done) resolve it once per batch via resolveHeadOnce() below instead of once per run.
// `resolvedHead === null` means "no git repo / HEAD unresolvable", established by the caller via
// resolveHeadOnce(); omitting the parameter entirely preserves today's behavior exactly (resolves
// HEAD itself, on every call).
export function isCurrentHead(commit: string, resolvedHead?: string | null): boolean {
  if (!commit) return true;
  // A concrete resolvedHead may come from a project repo (taskHeadCommit), so the store-repo check
  // only short-circuits when the caller has no head of its own.
  if (typeof resolvedHead !== "string" && !hasGitRepo()) return true;
  assertValidCommit(commit);
  if (resolvedHead !== undefined) return resolvedHead === commit;
  try {
    const head = execFileSync("git", ["-C", workspaceRoot(), "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    return head === commit;
  } catch {
    return false;
  }
}

// Resolves HEAD exactly once, for callers that need to check several commits/runs against the same
// HEAD in one batch (see isCurrentHead's resolvedHead param above). Mirrors isCurrentHead's own
// try/catch-to-false precedent, but returns the hash itself (or null) instead of a boolean.
export function resolveHeadOnce(): string | null {
  if (!hasGitRepo()) return null;
  try {
    return execFileSync("git", ["-C", workspaceRoot(), "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return null;
  }
}

export function isAutoCommitEnabled(): boolean {
  const c = readConfig();
  return c.git.enabled && c.git.auto_commit && hasGitRepo();
}

export type GitLogEntry = { hash: string; subject: string };
export function gitLogForTask(id?: string): GitLogEntry[] {
  const args = ["log", "--pretty=format:%h %s"];
  if (id !== undefined) {
    assertValidTaskId(id);
    args.push("--", `tasks/${id}.md`);
  }
  const out = runGit(args).trim();
  if (!out) return [];
  return out.split("\n").map((line) => {
    const sp = line.indexOf(" ");
    return sp === -1 ? { hash: line, subject: "" } : { hash: line.slice(0, sp), subject: line.slice(sp + 1) };
  });
}
export function gitDiffForTask(id?: string): string {
  if (id === undefined) return runGit(["diff"]);
  assertValidTaskId(id);
  return runGit(["diff", "--", `tasks/${id}.md`]);
}

type EventRow = { id: number; at: string; command: string; task_id: string | null; detail: string };

// Shared line-rendering for both the full rebuild and the incremental append below: parses each
// row's detail JSON, repairing (and persisting the repair) a corrupt row exactly as before, then
// redacts and serializes it. Returns the rendered lines plus the highest event id seen (0 if rows
// is empty), so callers can update the watermark without a second pass.
function renderEventLines(db: Database, rows: EventRow[]): { lines: string[]; maxId: number } {
  let maxId = 0;
  const lines = rows.map((r) => {
    maxId = Math.max(maxId, r.id);
    let detail: unknown;
    try {
      detail = JSON.parse(r.detail);
    } catch (err) {
      console.error(`writeEventsJsonl: failed to parse events.detail for event at=${r.at} command=${r.command}; substituting placeholder`, err);
      detail = redactValue({ parseError: true, raw: r.detail });
      db.query("UPDATE events SET detail=$detail WHERE id=$id").run({ $detail: JSON.stringify(detail), $id: r.id });
    }
    return JSON.stringify({ at: r.at, command: r.command, task_id: r.task_id, detail: redactValue(detail) });
  });
  return { lines, maxId };
}

function readWatermark(db: Database): { lastEventId: number; fileSize: number } | null {
  const row = db.query("SELECT last_event_id, file_size FROM events_jsonl_export WHERE id=1").get() as
    | { last_event_id: number; file_size: number }
    | null;
  return row ? { lastEventId: row.last_event_id, fileSize: row.file_size } : null;
}

function writeWatermark(db: Database, lastEventId: number, fileSize: number): void {
  db.query(
    "INSERT INTO events_jsonl_export (id, last_event_id, file_size) VALUES (1, $lastEventId, $fileSize) " +
      "ON CONFLICT(id) DO UPDATE SET last_event_id=$lastEventId, file_size=$fileSize"
  ).run({ $lastEventId: lastEventId, $fileSize: fileSize });
}

function rebuildEventsJsonl(db: Database): void {
  const rows = db.query("SELECT id, at, command, task_id, detail FROM events ORDER BY id").all() as EventRow[];
  const { lines, maxId } = renderEventLines(db, rows);
  const content = lines.length ? lines.join("\n") + "\n" : "";
  fs.writeFileSync(eventsJsonlPath(), content);
  writeWatermark(db, maxId, Buffer.byteLength(content, "utf8"));
}

// Append-only rewrite (perf finding: avoid re-serializing every event on every write). A durable
// watermark (migration 011, `events_jsonl_export`) records the last event id already on disk plus
// the file's byte size at that point. As long as the file's current size still matches the stored
// size, everything up to that watermark is trusted verbatim and only newer rows are appended; any
// mismatch at all (file missing, deleted, truncated, hand-edited) is treated as untrustworthy and
// falls back to a full rebuild -- this is always the conservative direction: we only ever trust a
// byte-exact match, never a partial/best-effort append onto something we can't verify.
export function writeEventsJsonl(): void {
  const db = getDb();
  try {
    const jsonlPath = eventsJsonlPath();
    const watermark = readWatermark(db);
    if (!watermark || !fs.existsSync(jsonlPath)) {
      rebuildEventsJsonl(db);
      return;
    }
    let currentSize: number;
    try {
      currentSize = fs.statSync(jsonlPath).size;
    } catch {
      rebuildEventsJsonl(db);
      return;
    }
    if (currentSize !== watermark.fileSize) {
      rebuildEventsJsonl(db);
      return;
    }
    const rows = db
      .query("SELECT id, at, command, task_id, detail FROM events WHERE id > $lastEventId ORDER BY id")
      .all({ $lastEventId: watermark.lastEventId }) as EventRow[];
    if (rows.length === 0) return;
    const { lines, maxId } = renderEventLines(db, rows);
    const appended = lines.join("\n") + "\n";
    fs.appendFileSync(jsonlPath, appended);
    writeWatermark(db, maxId, watermark.fileSize + Buffer.byteLength(appended, "utf8"));
  } finally {
    db.close();
  }
}

export function autoCommit(message: string): void {
  if (!isAutoCommitEnabled()) return;
  // Whole critical section under the workspace lock (Oracle Round 2, finding P1): no other process's
  // autoCommit/snapshot/init can interleave and stage a projection ahead of this events.jsonl.
  withGitLock(() => {
    // Re-export STALE projections from the DB first (finding 2). This heals any projection left stale
    // by an earlier crash between a prior command's DB commit and its projection export, so a later
    // unrelated write can never git-commit a stale projection alongside a fresh events.jsonl. A
    // crash-left-stale projection's file mtime always predates the row's own updated_at/created_at
    // (the crash happened between the DB commit and the projection write), so exportStaleProjections
    // -- which rewrites exactly the rows whose file is missing or older than the row -- always picks
    // it up; every projection stays a pure function of the DB, just rebuilt lazily instead of in full
    // on every commit. Use exportAllProjections (unconditional full rebuild) for `aiqa export
    // markdown` / `aiqa db doctor`, not here.
    exportStaleProjections();
    writeEventsJsonl();
    runGit(["add", "-A"]);
    if (!runGit(["status", "--porcelain"]).trim()) return;
    runGit(["commit", "-m", message]);
  });
}
