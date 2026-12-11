import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import {
  createRegression,
  createTask,
  createVerificationRun,
  deleteTask,
  exportAllProjections,
  listAttempts,
  migrateFromMarkdown,
} from "../../src/core/store";
import { claimTaskLease } from "../../src/core/leases";
import { submitReview } from "../../src/core/reviews";
import { createPrincipal } from "../../src/core/principals";
import { NOOP_OUTBOX_ADAPTER, publishOutbox, pruneOutbox } from "../../src/core/outbox";
import { regressionsDir } from "../../src/core/paths";
import { nowIso } from "../../src/core/task";
import type { RequestContext } from "../../src/core/context";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";

// Each id space (QA, AT, REV, REG, VR, LEASE) is minted from a durable id_counters row
// (src/core/db.ts, migration 008) instead of MAX(seq) over the surviving rows of its own table.
// deleteTaskRows empties all six tables for a deleted task, so before this counter existed every
// one of these spaces was at risk of re-minting a deleted task's id and handing it to unrelated
// new work -- for REG specifically that meant SILENTLY REWRITING a different task's
// regressions/<id>.md evidence file (see the last two tests below).

let tmpHome: string;
let tmpRepo: string;

function rawBase() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}
function base(overrides: Partial<ReturnType<typeof rawBase>> = {}) {
  return { ...rawBase(), ...overrides };
}

function ctxFor(principalId: string | null, actor?: string): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId,
    actor: actor ?? (principalId ?? "local-operator"),
    principalType: "human",
    scopes: [],
    zones: ["*"],
  };
}

function gitAt(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function initRepoWithCommit(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-idctr-repo-"));
  gitAt(repo, ["init"]);
  gitAt(repo, ["config", "user.email", "test@example.com"]);
  gitAt(repo, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
  gitAt(repo, ["add", "-A"]);
  gitAt(repo, ["commit", "-m", "initial commit"]);
  return repo;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-idctr-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  tmpRepo = initRepoWithCommit();
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpRepo, { recursive: true, force: true });
});

// --- one test per id space -----------------------------------------------------------------

test("QA-prefixed task ids are never re-minted after the task is deleted", () => {
  const first = createTask(base(), "# a\n", { type: "bug" });
  deleteTask(first);
  const second = createTask(base(), "# b\n", { type: "bug" });
  expect(second).not.toBe(first);
});

test("AT-prefixed attempt ids are never re-minted after the owning task is deleted", () => {
  process.env.AIQA_ACTOR = "agent-a";
  const id1 = runNew("bug", { project: "p", title: "T1", description: "d", repo: tmpRepo });
  runMove(id1, "in_progress");
  const firstAttemptId = listAttempts(id1)[0].id;
  deleteTask(id1);

  const id2 = runNew("bug", { project: "p", title: "T2", description: "d", repo: tmpRepo });
  runMove(id2, "in_progress");
  const secondAttemptId = listAttempts(id2)[0].id;
  expect(secondAttemptId).not.toBe(firstAttemptId);
});

test("REV-prefixed review ids are never re-minted after the owning task is deleted", () => {
  const db = getDb();
  const alice = createPrincipal({ name: "alice-reviewer", type: "agent" });
  const id1 = createTask(base({ repo: tmpRepo }), "# T1\n", { type: "bug" });
  const first = submitReview(db, id1, ctxFor(alice.id, "alice-reviewer"), { verdict: "approved" });
  deleteTask(id1);

  const id2 = createTask(base({ repo: tmpRepo }), "# T2\n", { type: "bug" });
  const second = submitReview(db, id2, ctxFor(alice.id, "alice-reviewer"), { verdict: "approved" });
  expect(second.id).not.toBe(first.id);
});

test("REG-prefixed regression ids are never re-minted after the owning task is deleted", () => {
  const id1 = createTask(base(), "# T1\n", { type: "bug" });
  const firstRegId = createRegression(
    id1,
    { mode: "manual", command: "x", expected: "y", title: "r1", created_at: nowIso() },
    null
  );
  deleteTask(id1);

  const id2 = createTask(base(), "# T2\n", { type: "bug" });
  const secondRegId = createRegression(
    id2,
    { mode: "manual", command: "x", expected: "y", title: "r2", created_at: nowIso() },
    null
  );
  expect(secondRegId).not.toBe(firstRegId);
});

test("VR-prefixed verification-run ids are never re-minted after the owning task is deleted", () => {
  const id1 = createTask(base(), "# T1\n", { type: "bug" });
  const firstVr = createVerificationRun(id1, { command: "test", exitCode: 0, output: "ok", commitHash: "abc", created_at: nowIso() });
  deleteTask(id1);

  const id2 = createTask(base(), "# T2\n", { type: "bug" });
  const secondVr = createVerificationRun(id2, { command: "test", exitCode: 0, output: "ok", commitHash: "abc", created_at: nowIso() });
  expect(secondVr.id).not.toBe(firstVr.id);
});

test("LEASE-prefixed lease ids are never re-minted after the owning task is deleted", () => {
  const db = getDb();
  const id1 = createTask(base(), "# T1\n", { type: "bug" });
  const { lease: firstLease } = claimTaskLease(db, id1, ctxFor(null));
  deleteTask(id1);

  const id2 = createTask(base(), "# T2\n", { type: "bug" });
  const { lease: secondLease } = claimTaskLease(db, id2, ctxFor(null));
  expect(secondLease.id).not.toBe(firstLease.id);
});

// --- the reviewer's executed failure, as a test ----------------------------------------------

// Original bug: 400 tasks created, all deleted, published, pruned, `events` wiped by
// migrateFromMarkdown({force:true}) -> the next create re-minted QA-0001, an id already published
// to consumers. This reproduces the same shape with a handful of tasks: delete every task,
// publish + prune the outbox, then wipe `events` directly (mirroring what migrateFromMarkdown does
// on force) -- with NEITHER ledger left to consult, only the durable counter can still know.
test("delete -> publish+prune outbox -> wipe events never re-mints an already-used QA id", async () => {
  const created: string[] = [];
  for (let i = 0; i < 5; i++) {
    created.push(createTask(base(), `# t${i}\n`, { type: "bug" }));
  }
  for (const id of created) deleteTask(id);

  const db = getDb();
  const publishedAt = nowIso();
  await publishOutbox(db, NOOP_OUTBOX_ADAPTER, { now: publishedAt, limit: 100 });
  const wellAfter = new Date(Date.parse(publishedAt) + 5 * 24 * 60 * 60 * 1000).toISOString();
  pruneOutbox(db, { olderThanDays: 1, now: wellAfter });
  db.query("DELETE FROM events").run();

  const next = createTask(base(), "# next\n", { type: "bug" });
  expect(created).not.toContain(next);
});

// --- migrate --force ----------------------------------------------------------------------

test("db migrate --force never re-mints an id at or below the highest id it just re-imported", () => {
  let highest = "";
  for (let i = 0; i < 5; i++) {
    highest = createTask(base(), `# t${i}\n`, { type: "bug" });
  }
  exportAllProjections();

  migrateFromMarkdown({ force: true });

  const next = createTask(base(), "# next\n", { type: "bug" });
  const highestSeq = parseInt(highest.split("-")[1] ?? "", 10);
  const nextSeqNum = parseInt(next.split("-")[1] ?? "", 10);
  expect(nextSeqNum).toBeGreaterThan(highestSeq);
});

// The case the test above CANNOT cover: a store whose counter is ALREADY AHEAD of the highest
// SURVIVING id -- exactly the state deletions leave behind, and exactly the state where
// raiseIdCounterFloor must be a no-op (never lower) rather than a floor-set. Only the newest two
// of five created tasks survive to be re-imported, so migrate --force's floor (3) sits strictly
// BELOW the counter's real value (6); if raiseIdCounterFloor ever unconditionally overwrote
// instead of only raising, this is the scenario that would silently re-mint QA-0003/4/5, ids
// already handed out and then deleted.
test("migrate --force cannot lower the QA counter below what deletions already advanced it to", () => {
  const created: string[] = [];
  for (let i = 0; i < 5; i++) {
    created.push(createTask(base(), `# t${i}\n`, { type: "bug" }));
  }
  // Delete the newest three -- only QA-0001/QA-0002 (and their projection files) survive.
  for (const id of created.slice(2)) deleteTask(id);

  const db = getDb();
  const before = db.query("SELECT next_seq FROM id_counters WHERE prefix='QA'").get() as { next_seq: number } | null;
  expect(before?.next_seq).toBe(6); // 5 creates landed the counter at 6

  exportAllProjections();
  migrateFromMarkdown({ force: true }); // re-imports only QA-0001/QA-0002; floor = 3

  // The property itself, named directly: the counter row must not have dropped to the floor.
  const after = db.query("SELECT next_seq FROM id_counters WHERE prefix='QA'").get() as { next_seq: number } | null;
  expect(after?.next_seq).toBe(6);

  const next = createTask(base(), "# next\n", { type: "bug" });
  expect(next).toBe("QA-0006");
  expect(created.slice(2)).not.toContain(next); // never QA-0003/0004/0005
});

// Same shape as above, for REG: five tasks each get one regression, the newest three tasks (and
// their regressions/regression files) are deleted, and migrate --force's floor (2) sits strictly
// below the REG counter's real value (6).
test("migrate --force cannot lower the REG counter below what deletions already advanced it to", () => {
  const taskIds: string[] = [];
  for (let i = 0; i < 5; i++) {
    const taskId = createTask(base(), `# t${i}\n`, { type: "bug" });
    taskIds.push(taskId);
    createRegression(taskId, { mode: "manual", command: "x", expected: "y", title: `r${i}`, created_at: nowIso() }, null);
  }
  for (const taskId of taskIds.slice(2)) deleteTask(taskId);

  const db = getDb();
  const before = db.query("SELECT next_seq FROM id_counters WHERE prefix='REG'").get() as { next_seq: number } | null;
  expect(before?.next_seq).toBe(6);

  exportAllProjections();
  migrateFromMarkdown({ force: true }); // re-imports only REG-0001/REG-0002; floor = 3

  const after = db.query("SELECT next_seq FROM id_counters WHERE prefix='REG'").get() as { next_seq: number } | null;
  expect(after?.next_seq).toBe(6);

  const newRegId = createRegression(
    taskIds[0],
    { mode: "manual", command: "z", expected: "w", title: "new", created_at: nowIso() },
    null
  );
  expect(newRegId).toBe("REG-0006");
});

// --- regression evidence file ------------------------------------------------------------------

test("deleting a task removes its regressions/<id>.md projection, so a later regression can never overwrite it", () => {
  const id1 = createTask(base(), "# T1\n", { type: "bug" });
  const regId = createRegression(
    id1,
    { mode: "manual", command: "x", expected: "y", title: "original evidence", created_at: nowIso() },
    null
  );
  const filePath = path.join(regressionsDir(), `${regId}.md`);
  expect(fs.existsSync(filePath)).toBe(true);

  deleteTask(id1);
  expect(fs.existsSync(filePath)).toBe(false);

  const id2 = createTask(base(), "# T2\n", { type: "bug" });
  const regId2 = createRegression(
    id2,
    { mode: "manual", command: "z", expected: "w", title: "unrelated evidence", created_at: nowIso() },
    null
  );
  // The durable counter guarantees a distinct id -- there is no path number left for a second
  // regression to collide on, so the deleted regression's file can never come back with different
  // content under it.
  expect(regId2).not.toBe(regId);
  expect(fs.existsSync(filePath)).toBe(false);
});
