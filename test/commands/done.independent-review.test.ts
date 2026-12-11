import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";
import {
  importFromMarkdown,
  loadTask,
  updateTask,
  setIndependentReviewPolicy,
  getIndependentReviewPolicy,
} from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { submitReview } from "../../src/core/reviews";
import { runPolicySet } from "../../src/commands/policy";
import type { RequestContext } from "../../src/core/context";

let tmpHome: string;
let repoDir: string;

function ctxFor(actor: string): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId: null,
    actor,
    principalType: "human",
    scopes: [],
    zones: ["*"],
  };
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-done-review-repo-"));
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-done-review-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
  repoDir = initRepo();
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  delete process.env.AIQA_SESSION_ID;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
});

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  const updated = body.replace("- [ ]", "- [x] verified manually");
  updateTask(id, data, updated, "comment", {});
}

function newReadyForFinalReview(project = "photon"): string {
  const id = runNew("bug", { project, title: "Bug", description: "Independent review gate.", repo: repoDir });
  checkAcceptanceCriteria(id);
  return id;
}

function approve(id: string, actor: string) {
  submitReview(getDb(), id, ctxFor(actor), { verdict: "approved" });
}

// --- policy off, no reviews: unchanged ---------------------------------------------------------

test("policy is off by default: no reviews at all still allows done", () => {
  const id = newReadyForFinalReview();

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  expect(getIndependentReviewPolicy(id)).toBe(false);
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- policy on, no review: blocked with new message ---------------------------------------------

test("policy enabled + no review recorded blocks done with the new review-required message", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  expect(() => runDone(id)).toThrow(/requires an independent review/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

// --- policy on, fresh approved review by a distinct actor: succeeds -----------------------------

test("policy enabled + a fresh approved review by a distinct actor succeeds", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  approve(id, "agent-b");

  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- policy on, approved then new commit: blocked again, historical row untouched --------------

test("policy enabled + approved review then a new commit lands: blocked again, and the historical review row is untouched", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  approve(id, "agent-b");
  const db = getDb();
  const before = db.query("SELECT * FROM reviews WHERE task_id=?").get(id) as Record<string, unknown>;

  fs.writeFileSync(path.join(repoDir, "b.txt"), "two\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "second"]);

  expect(() => runDone(id)).toThrow(/requires an independent review/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");

  const after = db.query("SELECT * FROM reviews WHERE task_id=?").get(id) as Record<string, unknown>;
  expect(after).toEqual(before);
});

// --- valid changes_requested blocks done WITH POLICY OFF (policy-independent rule) --------------

test("a valid changes_requested review blocks done even with the policy OFF", () => {
  const id = newReadyForFinalReview();

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  submitReview(getDb(), id, ctxFor("reviewer-b"), { verdict: "changes_requested", findings: "not quite" });

  expect(getIndependentReviewPolicy(id)).toBe(false);
  expect(() => runDone(id)).toThrow(/requested changes|rejected/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

// --- fails-closed, CONSTRUCTIBLE version: implementation move with NO actor set -----------------

test("policy enabled + implementation move recorded with no actor set: an approved review still BLOCKS with a cannot-determine-implementer message", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  // No AIQA_ACTOR/AIQA_SESSION_ID set at all for the implementation move.
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  approve(id, "bob");

  expect(() => runDone(id)).toThrow(/cannot determine who implemented/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

// --- actor-diffing inference is genuinely gone: a second actor running `aiqa pass` alone blocks --

test("policy enabled + a second actor running only `aiqa pass` (no real review submitted) is BLOCKED, proving the actor-diffing inference is gone", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  delete process.env.AIQA_ACTOR;

  process.env.AIQA_ACTOR = "agent-b";
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  expect(() => runDone(id)).toThrow(/requires an independent review/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

// --- AIQA_SESSION_ID honored as the actor fallback for the REVIEWER at submit time ---------------

test("AIQA_SESSION_ID is honored as the actor fallback for the reviewer at submit time", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  process.env.AIQA_SESSION_ID = "session-reviewer";
  const ctx: RequestContext = { requestId: crypto.randomUUID(), principalId: null, actor: null, principalType: "human", scopes: [], zones: ["*"] };
  const record = submitReview(getDb(), id, ctx, { verdict: "approved" });
  delete process.env.AIQA_SESSION_ID;

  expect(record.reviewerActor).toBe("session-reviewer");
  expect(() => runDone(id)).not.toThrow();
});

// --- setIndependentReviewPolicy / `aiqa policy set` unknown task throws --------------------------

test("setIndependentReviewPolicy throws for an unknown task id", () => {
  expect(() => setIndependentReviewPolicy("QA-9999", true)).toThrow(/Task not found/);
});

test("runPolicySet (aiqa policy set) throws for an unknown task id", () => {
  const ctx: RequestContext = { requestId: crypto.randomUUID(), principalId: null, actor: "op", principalType: "human", scopes: ["admin:policies"], zones: ["*"] };
  expect(() => runPolicySet("QA-9999", true, ctx)).toThrow(/Task not found/);
});

// --- importFromMarkdown with status: done hits the same gate -------------------------------------

test("importFromMarkdown with status: done hits the same review gate", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  const filePath = path.join(tmpHome, "tasks", `${id}.md`);
  const raw = fs.readFileSync(filePath, "utf-8");
  const withDone = raw.replace(/^status: .*$/m, "status: done");
  fs.writeFileSync(filePath, withDone);

  expect(() => importFromMarkdown(id)).toThrow(/requires an independent review/);
});

// --- retroactive-implementer-change regression ----------------------------------------------------

test("retroactive-implementer-change regression: approved review by actor B, then a second move -> ready_for_manual_test recorded by B again (tree unchanged) re-blocks done", () => {
  const id = newReadyForFinalReview();
  setIndependentReviewPolicy(id, true);

  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;

  approve(id, "agent-b");
  expect(() => runDone(id)).not.toThrow();

  // Retroactively, a second implementation move is recorded by the SAME actor as the reviewer,
  // with the tree unchanged (the review's reviewed_commit/reviewed_diff_hash still match) --
  // implementationActor() now reads "agent-b" as the most recent ready_for_manual_test mover, so
  // the implementer now equals the reviewer on re-check, and done must re-block.
  process.env.AIQA_ACTOR = "agent-b";
  runMove(id, "ready_for_manual_test");
  delete process.env.AIQA_ACTOR;

  expect(() => runDone(id)).toThrow(/same actor/);
});
