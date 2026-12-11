import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";
import { nextForRole } from "../../src/commands/next";
import { importFromMarkdown, loadTask, updateTask } from "../../src/core/store";
import { taskFilePath } from "../../src/core/task";
import { localHumanContext } from "../../src/core/context";
import { claimTaskLease, releaseLease } from "../../src/core/leases";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-leases-gate-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newTask(project = "p"): string {
  return runNew("bug", { project, title: "t", description: "d" });
}

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  const updated = body.replace("- [ ]", "- [x] verified manually");
  updateTask(id, data, updated, "comment", {});
}

function readyForFinalReview(): string {
  const id = newTask();
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "looks good");
  return id;
}

test("runMove to in_progress with no lease at all is allowed (backward-compat hinge)", () => {
  const id = newTask();
  expect(() => runMove(id, "in_progress")).not.toThrow();
  expect(loadTask(id).data.status).toBe("in_progress");
});

test("runMove to in_progress is blocked for a non-owner while a lease is active", () => {
  const id = newTask();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext());
  // The caller supplies no lease token at all -> rejected.
  expect(() => runMove(id, "in_progress")).toThrow(/leased/);
  expect(loadTask(id).data.status).not.toBe("in_progress");
});

test("runMove to in_progress succeeds for the lease owner supplying the correct token", () => {
  const id = newTask();
  const db = getDb();
  const { rawToken } = claimTaskLease(db, id, localHumanContext());
  expect(() => runMove(id, "in_progress", { leaseToken: rawToken })).not.toThrow();
  expect(loadTask(id).data.status).toBe("in_progress");
});

test("FIX B2 regression: an EXPIRED, unreleased lease does NOT block runMove into in_progress", () => {
  const id = newTask();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext(), { ttlMs: 1 });
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin past the 1ms TTL */ }
  expect(() => runMove(id, "in_progress")).not.toThrow();
  expect(loadTask(id).data.status).toBe("in_progress");
});

test("FIX B2 regression: an EXPIRED, unreleased lease does NOT block runDone", () => {
  const id = readyForFinalReview();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext(), { ttlMs: 1 });
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin past the 1ms TTL */ }
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("runDone is blocked while an active (non-expired) lease is open, INCLUDING the caller's own lease, and succeeds after release", () => {
  const id = readyForFinalReview();
  const db = getDb();
  const ctx = localHumanContext();
  const { lease, rawToken } = claimTaskLease(db, id, ctx);
  expect(() => runDone(id)).toThrow(/lease/);

  releaseLease(db, lease.id, ctx, rawToken);
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("the reviewer claim path (nextForRole, task_leases-independent) is never blocked by an active task_leases lease", () => {
  const id = readyForFinalReview();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext());
  const claimed = nextForRole("reviewer");
  expect(claimed?.id).toBe(id);
});

test("importFromMarkdown setting status: done while a lease is active is blocked by the same DoD gate", () => {
  const id = readyForFinalReview();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext());
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace(/status: ready_for_final_review/, "status: done");
  fs.writeFileSync(taskFilePath(id), edited);
  expect(() => importFromMarkdown()).toThrow(/lease/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

test("import cannot change an in-progress status while an active lease exists", () => {
  const id = newTask();
  claimTaskLease(getDb(), id, localHumanContext());
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace(/status: backlog/, "status: in_progress");
  fs.writeFileSync(taskFilePath(id), edited);
  expect(() => importFromMarkdown(id)).toThrow(/leased/);
  expect(loadTask(id).data.status).toBe("backlog");
});

test("runMove via a legacy alias cannot bypass another principal's active lease on the canonical task", () => {
  const id = newTask();
  const db = getDb();
  claimTaskLease(db, id, localHumanContext());
  db.query("UPDATE tasks SET legacy_id='QA-0777' WHERE id=?").run(id);
  expect(() => runMove("QA-0777", "in_progress")).toThrow(/leased/);
  expect(loadTask(id).data.status).not.toBe("in_progress");
});
