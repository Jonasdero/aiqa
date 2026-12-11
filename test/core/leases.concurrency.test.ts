import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createTask } from "../../src/core/store";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { claimTask, activeClaims } from "../../src/core/store";
import { localHumanContext } from "../../src/core/context";
import { nowIso } from "../../src/core/task";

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
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-lease-conc-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_LEASE_TTL_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function acquireCLI(home: string, taskId: string) {
  return Bun.spawn(["bun", "run", "src/cli.ts", "lease", "acquire", taskId, "--json"], {
    env: { ...process.env, AIQA_HOME: home },
    stdout: "pipe",
    stderr: "pipe",
  });
}

test("two concurrent real-subprocess `aiqa lease acquire` calls on the same task: exactly one succeeds, exactly one unreleased row exists", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });

  const a = acquireCLI(tmpHome, id);
  const b = acquireCLI(tmpHome, id);
  const [exitA, exitB] = await Promise.all([a.exited, b.exited]);
  const stdoutA = await new Response(a.stdout).text();
  const stdoutB = await new Response(b.stdout).text();

  // Local callers share one identity (principalId null), so no token rotation: the loser gets LeaseHeldError.
  const codes = [exitA, exitB].sort();
  expect(codes).toEqual([0, 1]); // exactly one succeeded, exactly one failed (LeaseHeldError)

  const winnerJson = exitA === 0 ? stdoutA : stdoutB;
  expect(() => JSON.parse(winnerJson)).not.toThrow();
  const winner = JSON.parse(winnerJson);
  expect(typeof winner.leaseId).toBe("string");

  const db = getDb();
  const rows = db.query("SELECT id FROM task_leases WHERE task_id=? AND released_at IS NULL").all(id) as { id: string }[];
  expect(rows.length).toBe(1);
  expect(rows[0].id).toBe(winner.leaseId);
});

test("crash recovery: after a real acquire genuinely completes and the process never releases, a second process can reclaim once the TTL expires, and a lease.reclaim event exists", async () => {
  // FIX M3: do NOT kill mid-operation (that would race lock.ts's own stale-reclaim gate and flake
  // this test) -- the meaningful behavior here is TTL-expiry-then-reclaim, not simulating a literal
  // SIGKILL. A short AIQA_LEASE_TTL_MS makes the "crash" (never releasing) expire quickly.
  process.env.AIQA_LEASE_TTL_MS = "50";
  const id = createTask(base(), "# T\n", { type: "bug" });

  const first = acquireCLI(tmpHome, id);
  const firstExit = await first.exited;
  expect(firstExit).toBe(0); // assert the acquire genuinely completed before treating it as "crashed"
  const firstJson = JSON.parse(await new Response(first.stdout).text());
  expect(typeof firstJson.leaseId).toBe("string");

  // Wait out the TTL (no release ever happens -- simulating the crashed holder).
  await new Promise((r) => setTimeout(r, 150));

  const second = acquireCLI(tmpHome, id);
  const secondExit = await second.exited;
  expect(secondExit).toBe(0);
  const secondJson = JSON.parse(await new Response(second.stdout).text());
  expect(secondJson.leaseId).not.toBe(firstJson.leaseId);

  const db = getDb();
  const reclaimEvents = db
    .query("SELECT detail FROM events WHERE task_id=? AND command='lease.reclaim'")
    .all(id) as { detail: string }[];
  expect(reclaimEvents.length).toBe(1);
  const detail = JSON.parse(reclaimEvents[0].detail);
  expect(detail.lease_id).toBe(firstJson.leaseId);
});

test("a `next`-claim (claimed_by/claimed_until) and a task_leases claim on the same task can both succeed without either blocking the other -- proof the two mechanisms don't collide at the DB level, NOT a strong non-interaction guarantee (see FIX F2's honesty note)", async () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();

  const claimed = claimTask(id, "session-x", new Date(Date.now() + 60_000).toISOString(), nowIso(), localHumanContext());
  expect(claimed).toBe(true);
  expect(activeClaims([id], nowIso()).has(id)).toBe(true);

  const cli = acquireCLI(tmpHome, id);
  const exitCode = await cli.exited;
  expect(exitCode).toBe(0); // the task_leases claim succeeds regardless of the unrelated `next`-style claim

  const leaseRows = db.query("SELECT id FROM task_leases WHERE task_id=? AND released_at IS NULL").all(id) as { id: string }[];
  expect(leaseRows.length).toBe(1);
});
