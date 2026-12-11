import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { createTask, currentReviewedState, deleteTask, deleteProject, doneProblems, loadTask, setTaskPolicy, updateTask } from "../../src/core/store";
import { createPrincipal } from "../../src/core/principals";
import { nowIso } from "../../src/core/task";
import type { RequestContext } from "../../src/core/context";
import { annotateReviewCurrency, currentValidReview, listReviews, resolvedImplementerActor, submitReview } from "../../src/core/reviews";
import { runReviewSubmit } from "../../src/commands/review";
import { runMove } from "../../src/commands/move";

let tmpHome: string;
let repoDir: string;

function base(overrides: Partial<ReturnType<typeof rawBase>> = {}) {
  return { ...rawBase(), ...overrides };
}
function rawBase() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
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

function git(args: string[]): string {
  return execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf8" });
}

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-reviews-repo-"));
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-reviews-"));
  process.env.AIQA_HOME = tmpHome;
  repoDir = initRepo();
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  delete process.env.AIQA_SESSION_ID;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
});

function newTaskWithRepo(): string {
  return createTask(base({ repo: repoDir }), "# T\n", { type: "bug" });
}

// --- round trip -----------------------------------------------------------------------------

test("submitReview round-trips reviewed_commit/reviewed_diff_hash/reviewer_actor/reviewer_principal_id", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const alice = createPrincipal({ name: "alice-reviewer", type: "agent" });
  const record = submitReview(db, id, ctxFor(alice.id, "alice-reviewer"), { verdict: "approved" });

  expect(record.taskId).toBe(id);
  expect(record.reviewerPrincipalId).toBe(alice.id);
  expect(record.reviewerActor).toBe("alice-reviewer");
  expect(record.reviewedCommit).toBe(git(["rev-parse", "HEAD"]).trim());
  expect(record.reviewedDiffHash.length).toBeGreaterThan(0);
  expect(record.verdict).toBe("approved");
  expect(record.id.startsWith("REV-")).toBe(true);

  const rows = listReviews(db, id);
  expect(rows.length).toBe(1);
  expect(rows[0].id).toBe(record.id);
});

// --- implementer-is-reviewer rejected --------------------------------------------------------

test("implementer submitting a review of their own work is rejected", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  process.env.AIQA_ACTOR = "agent-a";
  updateTask(id, { ...loadTask(id).data, status: "ready_for_manual_test" }, loadTask(id).body, "move", { to: "ready_for_manual_test" });
  delete process.env.AIQA_ACTOR;

  expect(() => submitReview(db, id, ctxFor(null, "agent-a"), { verdict: "approved" })).toThrow(/cannot review their own work/);
});

// --- no-resolvable-actor rejected -------------------------------------------------------------

test("submitting a review with no resolvable actor is rejected", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const ctx: RequestContext = { requestId: crypto.randomUUID(), principalId: null, actor: null, principalType: "human", scopes: [], zones: ["*"] };
  expect(() => submitReview(db, id, ctx, { verdict: "approved" })).toThrow(/cannot submit a review without an identity/);
});

// --- empty findings validation ------------------------------------------------------------------

test("empty findings is rejected for changes_requested and rejected, but allowed for approved", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  expect(() => submitReview(db, id, ctxFor(null, "r1"), { verdict: "changes_requested", findings: "" })).toThrow(/findings are required/);
  expect(() => submitReview(db, id, ctxFor(null, "r1"), { verdict: "rejected" })).toThrow(/findings are required/);
  expect(() => submitReview(db, id, ctxFor(null, "r1"), { verdict: "approved" })).not.toThrow();
});

// --- unresolvable repo rejected, no row written -------------------------------------------------

test("an unresolvable repo is rejected and writes no row", () => {
  const id = createTask(base({ repo: "" }), "# T\n", { type: "bug" });
  const db = getDb();
  expect(() => submitReview(db, id, ctxFor(null, "r1"), { verdict: "approved" })).toThrow(/cannot resolve/);
  expect(listReviews(db, id).length).toBe(0);
});

// --- append-only + retraction unblocks done ------------------------------------------------------

test("append-only: changes_requested then approved against an unchanged tree writes 2 rows, keeps the first byte-identical, and flips the done-gate outcome", () => {
  const id = newTaskWithRepo();
  const db = getDb();

  const first = submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "changes_requested", findings: "fix the thing" });
  const rowsAfterFirst = listReviews(db, id);
  expect(rowsAfterFirst.length).toBe(1);

  // Policy-independent block: a valid changes_requested review blocks done, policy OFF.
  const { data, body } = loadTask(id);
  const problemsBlocked = doneProblems(db, { ...data, role: "task" }, body);
  expect(problemsBlocked.some((p) => /requested changes|rejected/.test(p))).toBe(true);

  const second = submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });
  const rowsAfterSecond = listReviews(db, id);
  expect(rowsAfterSecond.length).toBe(2);
  expect(rowsAfterSecond[0]).toEqual(first);
  expect(rowsAfterSecond[1].id).toBe(second.id);

  const problemsUnblocked = doneProblems(db, { ...loadTask(id).data, role: "task" }, loadTask(id).body);
  expect(problemsUnblocked.some((p) => /requested changes|rejected/.test(p))).toBe(false);
});

// --- staleness ------------------------------------------------------------------------------

test("currentValidReview returns null after a new commit lands", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });

  fs.writeFileSync(path.join(repoDir, "b.txt"), "two\n");
  execFileSync("git", ["-C", repoDir, "add", "."]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", "second"]);

  const { data } = loadTask(id);
  const state = currentReviewedState(data);
  expect(currentValidReview(db, id, state!)).toBeNull();
});

test("currentValidReview returns null after a tracked-file edit", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });

  fs.writeFileSync(path.join(repoDir, "a.txt"), "one-edited\n");

  const { data } = loadTask(id);
  const state = currentReviewedState(data);
  expect(currentValidReview(db, id, state!)).toBeNull();
});

test("currentValidReview returns null after a new untracked file appears", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });

  fs.writeFileSync(path.join(repoDir, "untracked.txt"), "new\n");

  const { data } = loadTask(id);
  const state = currentReviewedState(data);
  expect(currentValidReview(db, id, state!)).toBeNull();
});

// --- resolvedImplementerActor fallback ------------------------------------------------------

test("resolvedImplementerActor falls back to the newest actor-bearing attempts row when implementationActor is null", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  process.env.AIQA_ACTOR = "attempt-actor";
  const { data, body } = loadTask(id);
  updateTask(id, { ...data, status: "in_progress" }, body, "move", { to: "in_progress" });
  delete process.env.AIQA_ACTOR;
  // Move back out WITHOUT going through ready_for_manual_test (so implementationActor stays null),
  // closing the open attempt row with the actor recorded at open time.
  const { data: data2, body: body2 } = loadTask(id);
  updateTask(id, { ...data2, status: "blocked" }, body2, "move", { to: "blocked" });

  expect(resolvedImplementerActor(db, id)).toBe("attempt-actor");
});

// --- deleteTask / deleteProject remove reviews (no FK error) --------------------------------

test("deleteTask removes reviews with no FK error", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });
  expect(() => deleteTask(id)).not.toThrow();
  expect(listReviews(db, id).length).toBe(0);
});

test("deleteProject removes reviews too", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });
  expect(() => deleteProject("p")).not.toThrow();
  const rows = db.query("SELECT * FROM reviews WHERE task_id=?").all(id);
  expect(rows.length).toBe(0);
});

// --- missing scope / forbidden zone (runReviewSubmit/runReviewList) -------------------------

test("runReviewSubmit rejects a ctx missing review:submit scope", () => {
  const id = newTaskWithRepo();
  const ctx: RequestContext = { requestId: crypto.randomUUID(), principalId: "PRIN-x", actor: "someone", principalType: "agent", scopes: [], zones: ["local"] };
  expect(() => runReviewSubmit(id, { verdict: "approved" }, ctx)).toThrow(/missing scope/);
});

test("runReviewSubmit rejects a ctx whose zones forbid the task's placement zone", () => {
  const id = newTaskWithRepo();
  const ctx: RequestContext = { requestId: crypto.randomUUID(), principalId: "PRIN-x", actor: "someone", principalType: "agent", scopes: ["review:submit"], zones: ["other-zone"] };
  expect(() => runReviewSubmit(id, { verdict: "approved" }, ctx)).toThrow(/not allowed/);
});

// --- large uncommitted diff regression (ENOBUFS) --------------------------------------------

test("a large (>1MiB) uncommitted diff does not throw ENOBUFS", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const bigContent = "x".repeat(2 * 1024 * 1024);
  fs.writeFileSync(path.join(repoDir, "big.txt"), bigContent);
  git(["add", "big.txt"]);

  expect(() => submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" })).not.toThrow();
});

// --- CURRENT/STALE annotation on the canonical retraction flow ------------------------------

test("annotateReviewCurrency marks only the newest matching review current after a changes_requested -> approved retraction", () => {
  const id = newTaskWithRepo();
  const db = getDb();

  const stale = submitReview(db, id, ctxFor(null, "reviewer-1"), {
    verdict: "changes_requested",
    findings: "needs work",
  });
  const current = submitReview(db, id, ctxFor(null, "reviewer-1"), { verdict: "approved" });

  const annotated = annotateReviewCurrency(db, id, listReviews(db, id));
  const staleRow = annotated.find((r) => r.id === stale.id);
  const currentRow = annotated.find((r) => r.id === current.id);

  expect(staleRow?.current).toBe(false);
  expect(currentRow?.current).toBe(true);
});

test("authenticated implementer cannot approve their own service-mode work", async () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const alice = createPrincipal({ name: "service-implementer", type: "agent" });
  const ctx = ctxFor(alice.id, "service-implementer");
  process.env.AIQA_ACTOR = "server-daemon";
  runMove(id, "ready_for_ai", { ctx });
  runMove(id, "in_progress", { ctx });
  runMove(id, "ready_for_manual_test", { ctx });
  expect(resolvedImplementerActor(db, id)).toBe("service-implementer");
  expect(() => submitReview(db, id, ctx, { verdict: "approved" })).toThrow(/cannot review their own work/);
});

test.each([
  ["service-implementer", "service-implementer (ts:login)"],
  ["service-implementer (ts:login)", "service-implementer"],
  ["session custom label", "another label"],
])("same authenticated principal cannot self-review across actor labels: %s and %s", (implementer, reviewer) => {
  const id = newTaskWithRepo();
  const db = getDb();
  const principal = createPrincipal({ name: "service-implementer", type: "agent" });
  const workCtx = ctxFor(principal.id, implementer);
  const reviewCtx = ctxFor(principal.id, reviewer);
  runMove(id, "ready_for_ai", { ctx: workCtx });
  runMove(id, "in_progress", { ctx: workCtx });
  runMove(id, "ready_for_manual_test", { ctx: workCtx });
  expect(() => submitReview(db, id, reviewCtx, { verdict: "approved" })).toThrow(/cannot review their own work/);
});

test("completion rejects an older approval by the same principal under a different actor label", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const implementer = createPrincipal({ name: "person-one", type: "agent" });
  const reviewer = createPrincipal({ name: "person-two", type: "agent" });
  const ctx = ctxFor(implementer.id, "person-one (ts:login)");
  runMove(id, "ready_for_ai", { ctx });
  runMove(id, "in_progress", { ctx });
  runMove(id, "ready_for_manual_test", { ctx });
  const review = submitReview(db, id, ctxFor(reviewer.id, "person-two"), { verdict: "approved" });
  db.query("UPDATE reviews SET reviewer_principal_id=?, reviewer_actor=? WHERE id=?").run(implementer.id, "person-one", review.id);
  db.query("INSERT INTO task_policy (task_id, require_independent_reviewer, created_at, updated_at) VALUES (?, 'true', ?, ?)").run(id, nowIso(), nowIso());
  const task = loadTask(id);
  expect(doneProblems(db, task.data, task.body).some((p) => /same actor/.test(p))).toBe(true);
});

test("authenticated reviews reject historical implementation attributed only to a daemon", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  const alice = createPrincipal({ name: "real-implementer", type: "agent" });
  process.env.AIQA_ACTOR = "server-daemon";
  runMove(id, "ready_for_ai");
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");
  setTaskPolicy(id, { requireIndependentReviewer: true });
  expect(() => submitReview(db, id, ctxFor(alice.id, "real-implementer"), { verdict: "approved" })).toThrow(/cannot determine.*implement/i);
});

test("completion rejects a historical authenticated approval when implementation only names a daemon", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  process.env.AIQA_ACTOR = "server-daemon";
  runMove(id, "ready_for_ai");
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");
  const review = submitReview(db, id, ctxFor(null, "local-reviewer"), { verdict: "approved" });
  const principal = createPrincipal({ name: "real-implementer", type: "agent" });
  db.query("UPDATE reviews SET reviewer_principal_id=?, reviewer_actor=? WHERE id=?").run(principal.id, "real-implementer", review.id);
  db.query("INSERT INTO task_policy (task_id, require_independent_reviewer, created_at, updated_at) VALUES (?, 'true', ?, ?)").run(id, nowIso(), nowIso());
  const task = loadTask(id);
  expect(doneProblems(db, task.data, task.body).some((p) => /cannot determine authenticated implementer/.test(p))).toBe(true);
});

test("bootstrap service identity cannot approve daemon-attributed historical work", () => {
  const id = newTaskWithRepo();
  const db = getDb();
  process.env.AIQA_ACTOR = "server-daemon";
  runMove(id, "ready_for_ai");
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");
  setTaskPolicy(id, { requireIndependentReviewer: true });
  const ctx = { ...ctxFor(null, "bootstrap"), principalType: "service" as const };
  expect(() => submitReview(db, id, ctx, { verdict: "approved" })).toThrow(/cannot determine.*implement/i);
});
