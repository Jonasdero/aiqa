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
import { runGitInit } from "../../src/commands/git";
import { runVerify } from "../../src/commands/verify";
import { runScopeSet } from "../../src/commands/scope";
import { getDb } from "../../src/core/db";
import { submitReview } from "../../src/core/reviews";
import { createPrincipal } from "../../src/core/principals";
import {
  createVerificationRun,
  doneProblems,
  importFromMarkdown,
  isVerificationRunStale,
  listVerificationRuns,
  loadTask,
  setTaskPolicy,
  updateTask,
} from "../../src/core/store";
import { policyDisableHint, POLICY_KEYS, type TaskPolicy } from "../../src/core/policy";
import type { RequestContext } from "../../src/core/context";

// Phase 9 (docs/architecture/agent-work-ledger-plan.md Section 9): for EACH of the seven policy
// flags, a blocked/lenient PAIR. The lenient half of every pair is the backwards-compatibility
// contract: flag false + the same violated condition -> `aiqa done` SUCCEEDS, and for the three
// dimensions that warn today the warning is still emitted on stderr.

let tmpHome: string;
let repoDir: string;
let stderrLines: string[];
let realConsoleError: typeof console.error;

function initRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-policy-gates-repo-"));
  execFileSync("git", ["-C", dir, "init", "-q"]);
  execFileSync("git", ["-C", dir, "config", "user.email", "t@example.com"]);
  execFileSync("git", ["-C", dir, "config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  execFileSync("git", ["-C", dir, "add", "."]);
  execFileSync("git", ["-C", dir, "commit", "-q", "-m", "init"]);
  return dir;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-policy-gates-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
  repoDir = initRepo();
  stderrLines = [];
  realConsoleError = console.error;
  console.error = (...args: unknown[]) => {
    stderrLines.push(args.map(String).join(" "));
  };
});

afterEach(() => {
  console.error = realConsoleError;
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(repoDir, { recursive: true, force: true });
});

function ctxFor(actor: string, principalId: string | null = null): RequestContext {
  return { requestId: crypto.randomUUID(), principalId, actor, principalType: "human", scopes: [], zones: ["*"] };
}

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("- [ ]", "- [x] verified manually"), "comment", {});
}

// A task sitting at ready_for_final_review with every content invariant satisfied, so the ONLY
// thing that can block `aiqa done` is a policy gate.
function readyTask(opts: { repo?: string } = {}): string {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Policy gates.",
    ...(opts.repo === undefined ? { repo: repoDir } : opts.repo === "" ? {} : { repo: opts.repo }),
  });
  checkAcceptanceCriteria(id);
  process.env.AIQA_ACTOR = "agent-a";
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  delete process.env.AIQA_ACTOR;
  return id;
}

// Tasks here point at repoDir, and verification freshness is measured against the task's project
// repo (PC-0645), so "new code landed" means a commit THERE, not in the aiqa store.
function commitInProjectRepo(message: string): void {
  fs.writeFileSync(path.join(repoDir, `extra-${Date.now()}-${Math.random()}.txt`), "more\n");
  execFileSync("git", ["-C", repoDir, "add", "-A"]);
  execFileSync("git", ["-C", repoDir, "commit", "-q", "-m", message]);
}

function allFlags(value: boolean): TaskPolicy {
  return Object.fromEntries(POLICY_KEYS.map((k) => [k, value])) as unknown as TaskPolicy;
}

// FIX 4: every fail-closed problem line must name its exact disabling command. Asserted by string
// match, for every one of the seven flags.
function expectBlockedNaming(id: string, key: keyof TaskPolicy, run: () => void, matcher: RegExp): void {
  let message = "";
  expect(() => {
    try {
      run();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
      throw err;
    }
  }).toThrow();
  expect(message).toMatch(matcher);
  expect(message).toContain(policyDisableHint(id, key));
}

// --- 1. require_fresh_verification -------------------------------------------------------------

test("require_fresh_verification=true blocks when the NEWEST verification run is stale, naming its disabling command", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo evidence" });
  commitInProjectRepo("follow-up commit makes the newest run stale");

  setTaskPolicy(id, { requireFreshVerification: true });
  expectBlockedNaming(id, "requireFreshVerification", () => runDone(id), /newest verification run \(VR-0001\) is stale/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

test("require_fresh_verification=true is not neutralized by a newer UNTRUSTED run that claims the current HEAD", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo evidence" });
  commitInProjectRepo("follow-up commit makes the trusted run stale");
  const head = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  createVerificationRun(id, { command: "remote claim", exitCode: 0, output: "", commitHash: head, created_at: new Date().toISOString() });

  setTaskPolicy(id, { requireFreshVerification: true });
  expectBlockedNaming(id, "requireFreshVerification", () => runDone(id), /newest verification run \(VR-0001\) is stale/);
});

// FIX 1's headline case: the permanent-block trap. verification_runs is append-only, so the normal
// verify -> commit -> re-verify workflow permanently leaves OLDER runs stale. If "any stale run
// blocks", such a task can never be completed and re-running `aiqa verify` cannot cure it.
test("FIX 1: require_fresh_verification=true PASSES when an OLDER run is stale but the newest run is fresh", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo first-evidence" });
  commitInProjectRepo("second commit");
  const newest = runVerify(id, { cmd: "echo second-evidence" });

  setTaskPolicy(id, { requireFreshVerification: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
  expect(newest.id).toBe("VR-0002");
});

// The 9999 -> 10000 id boundary. `VR-NNNN` ids are TEXT and padStart(4) does NOT cap, so
// lexicographically "VR-10000" < "VR-9999". An `ORDER BY id` newest-run selection therefore starts
// returning VR-9999 forever once the global run counter passes 9999 -- and since VR-9999 is
// permanently stale (append-only table, HEAD has moved on), that resurrects the exact uncurable
// permanent-block trap FIX 1 exists to eliminate, just deferred. `ORDER BY seq` (the monotonic
// INTEGER allocation counter) is immune. Seeding seq=9998 makes the next two REAL `aiqa verify`
// calls land on either side of the boundary, so this drives the actual allocation path.
test("FIX 1 at the VR-9999 -> VR-10000 id boundary: newest-run selection follows seq, not lexicographic id", () => {
  const id = readyTask();
  runGitInit();
  const seedDb = getDb();
  try {
    seedDb
      .query(
        `INSERT INTO verification_runs (id,seq,task_id,command,exit_code,output,commit_hash,created_at,actor)
         VALUES ($id,$seq,$task_id,'echo seed',0,'','','2026-01-01T00:00:00.000Z',NULL)`
      )
      .run({ $id: "VR-9998", $seq: 9998, $task_id: id });
  } finally {
    seedDb.close();
  }

  const older = runVerify(id, { cmd: "echo first-evidence" });
  commitInProjectRepo("second commit makes VR-9999 stale");
  const newest = runVerify(id, { cmd: "echo second-evidence" });

  // Boundary actually crossed: 4-digit padding stopped applying.
  expect(older.id).toBe("VR-9999");
  expect(newest.id).toBe("VR-10000");
  // The ordering contract policyGateProblems relies on: last element is the genuinely newest run.
  expect(listVerificationRuns(id).at(-1)!.id).toBe("VR-10000");
  expect(isVerificationRunStale(older)).toBe(true);

  // With ORDER BY id this blocks on the permanently-stale VR-9999 and no `aiqa verify` can cure it.
  setTaskPolicy(id, { requireFreshVerification: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_fresh_verification=true PASSES with zero verification runs (nothing is stale; that is require_verification_success's job)", () => {
  const id = readyTask();
  runGitInit();
  setTaskPolicy(id, { requireFreshVerification: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_fresh_verification=false leaves a stale run as a WARNING only, and `aiqa done` still succeeds", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo evidence" });
  commitInProjectRepo("follow-up commit");

  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
  expect(stderrLines.join("\n")).toContain("stale verification run(s)");
});

// --- 2. require_independent_reviewer -----------------------------------------------------------

test("require_independent_reviewer=true blocks with no valid review, naming its disabling command", () => {
  const id = readyTask();
  setTaskPolicy(id, { requireIndependentReviewer: true });
  expectBlockedNaming(id, "requireIndependentReviewer", () => runDone(id), /requires an independent review/);
});

test("require_independent_reviewer=false allows done with no review at all (unchanged Phase 8 behavior)", () => {
  const id = readyTask();
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- 3. enforce_scope ---------------------------------------------------------------------------

test("enforce_scope=true blocks when changed files fall outside the declared manifest, naming its disabling command", () => {
  const id = readyTask();
  runScopeSet(id, { glob: "src/**" });
  fs.writeFileSync(path.join(repoDir, "out-of-scope.txt"), "drifted\n");

  setTaskPolicy(id, { enforceScope: true });
  expectBlockedNaming(id, "enforceScope", () => runDone(id), /fall outside .*declared change-scope manifest/);
});

test("enforce_scope=false leaves scope drift as a WARNING only, and `aiqa done` still succeeds", () => {
  const id = readyTask();
  runScopeSet(id, { glob: "src/**" });
  fs.writeFileSync(path.join(repoDir, "out-of-scope.txt"), "drifted\n");

  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
  expect(stderrLines.join("\n")).toContain("change-scope manifest");
});

test("enforce_scope=true with a manifest set but an UNRESOLVABLE repo FAILS CLOSED", () => {
  const id = readyTask();
  runScopeSet(id, { glob: "src/**" });
  // Blank the task's repo AFTER the manifest is recorded: computeScopeCheck can no longer resolve
  // a repo, so it returns checked:false -- which must block, not silently pass.
  const { data, body } = loadTask(id);
  updateTask(id, { ...data, repo: "" }, body, "comment", {});

  setTaskPolicy(id, { enforceScope: true });
  expectBlockedNaming(id, "enforceScope", () => runDone(id), /declared scope could not be checked/);
});

test("enforce_scope=true with NO manifest declared produces no problem (this flag does not itself require a manifest)", () => {
  const id = readyTask();
  setTaskPolicy(id, { enforceScope: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- 4. enforce_repo_binding -------------------------------------------------------------------

test("enforce_repo_binding=true blocks when the command runs from a different repo than the task declares", () => {
  const id = readyTask();
  setTaskPolicy(id, { enforceRepoBinding: true });
  // The test runner's cwd is this repository, never the task's tmp repo -> repoMismatch.
  expectBlockedNaming(id, "enforceRepoBinding", () => runDone(id), /declares repo .* but the current working directory resolves to a different repo/);
});

test("enforce_repo_binding=false leaves a repo mismatch as a WARNING only, and `aiqa done` still succeeds", () => {
  const id = readyTask();
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
  expect(stderrLines.join("\n")).toContain("resolves to a different repo");
});

test("enforce_repo_binding=true PASSES when doneProblems is given the task's own checkout as cwd", () => {
  const id = readyTask();
  setTaskPolicy(id, { enforceRepoBinding: true });
  const { data, body } = loadTask(id);
  expect(doneProblems(getDb(), data, body, { cwd: repoDir })).toEqual([]);
});

// FIX 4: a repo-less task with this flag on must not be bricked by an unhelpful raw reason.
test("FIX 4: enforce_repo_binding=true on a task with NO repo declared blocks with an ACTIONABLE message", () => {
  const id = readyTask({ repo: "" });
  setTaskPolicy(id, { enforceRepoBinding: true });
  let message = "";
  try {
    runDone(id);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  // The hint must name commands that ACTUALLY EXIST (COMMAND_TABLE in src/cli.ts has no `repo`
  // command); it mirrors require_clean_worktree's sibling message verbatim.
  expect(message).toContain("set --repo on the task or `aiqa project set --repo`");
  expect(message).toContain(policyDisableHint(id, "enforceRepoBinding"));
});

// --- 5. require_clean_worktree -----------------------------------------------------------------

test("require_clean_worktree=true blocks on an uncommitted/untracked file in the TASK'S repo", () => {
  const id = readyTask();
  fs.writeFileSync(path.join(repoDir, "scratch.txt"), "dirty\n");
  setTaskPolicy(id, { requireCleanWorktree: true });
  expectBlockedNaming(id, "requireCleanWorktree", () => runDone(id), /uncommitted\/untracked file\(s\): scratch\.txt/);
});

test("require_clean_worktree=true PASSES on a clean task repo, regardless of the caller's cwd", () => {
  const id = readyTask();
  setTaskPolicy(id, { requireCleanWorktree: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_clean_worktree=false is a no-op: a dirty task repo does not block done", () => {
  const id = readyTask();
  fs.writeFileSync(path.join(repoDir, "scratch.txt"), "dirty\n");
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_clean_worktree=true with an UNRESOLVABLE repo FAILS CLOSED", () => {
  const id = readyTask({ repo: "" });
  setTaskPolicy(id, { requireCleanWorktree: true });
  expectBlockedNaming(id, "requireCleanWorktree", () => runDone(id), /repo could not be resolved/);
});

// --- 6. require_verification_success -----------------------------------------------------------

test("require_verification_success=true blocks with ZERO verification runs", () => {
  const id = readyTask();
  runGitInit();
  setTaskPolicy(id, { requireVerificationSuccess: true });
  expectBlockedNaming(id, "requireVerificationSuccess", () => runDone(id), /no passing verification run recorded against the current HEAD/);
});

test("require_verification_success=true blocks when the only green run is STALE", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo green" });
  commitInProjectRepo("follow-up commit");

  setTaskPolicy(id, { requireVerificationSuccess: true });
  expectBlockedNaming(id, "requireVerificationSuccess", () => runDone(id), /no passing verification run/);
});

test("require_verification_success=true blocks when the only FRESH run FAILED", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "exit 7" });
  setTaskPolicy(id, { requireVerificationSuccess: true });
  expectBlockedNaming(id, "requireVerificationSuccess", () => runDone(id), /no passing verification run/);
});

test("require_verification_success=true PASSES with a green run at the current HEAD", () => {
  const id = readyTask();
  runGitInit();
  runVerify(id, { cmd: "echo green" });
  setTaskPolicy(id, { requireVerificationSuccess: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_verification_success=false is a no-op: zero verification runs does not block done", () => {
  const id = readyTask();
  runGitInit();
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- 7. require_human_approval -----------------------------------------------------------------

test("require_human_approval=true blocks when no valid approved review exists at all", () => {
  const id = readyTask();
  setTaskPolicy(id, { requireHumanApproval: true });
  expectBlockedNaming(id, "requireHumanApproval", () => runDone(id), /requires a currently-valid approved review submitted by a HUMAN principal/);
});

test("require_human_approval=true blocks when the approver is an AGENT-typed principal", () => {
  const id = readyTask();
  const agent = createPrincipal({ name: "review-bot", type: "agent" });
  submitReview(getDb(), id, ctxFor("review-bot", agent.id), { verdict: "approved" });

  setTaskPolicy(id, { requireHumanApproval: true });
  expectBlockedNaming(id, "requireHumanApproval", () => runDone(id), /was submitted by a agent-typed principal/);
});

test("require_human_approval=true PASSES when the approver is a HUMAN-typed principal", () => {
  const id = readyTask();
  const human = createPrincipal({ name: "alice", type: "human" });
  submitReview(getDb(), id, ctxFor("alice", human.id), { verdict: "approved" });

  setTaskPolicy(id, { requireHumanApproval: true });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("require_human_approval=false is a no-op: an agent-approved review does not block done", () => {
  const id = readyTask();
  const agent = createPrincipal({ name: "review-bot", type: "agent" });
  submitReview(getDb(), id, ctxFor("review-bot", agent.id), { verdict: "approved" });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

// --- FIX 2: require_human_approval must not be skipped by reviewProblems' early returns ---------

test("FIX 2: require_human_approval on + require_independent_reviewer OFF + an unresolvable repo is BLOCKED (no fail-open)", () => {
  const id = readyTask({ repo: "" });
  setTaskPolicy(id, { requireHumanApproval: true, requireIndependentReviewer: false });
  let message = "";
  try {
    runDone(id);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toMatch(/cannot resolve .* repo to validate its review evidence/);
  expect(message).toContain(policyDisableHint(id, "requireHumanApproval"));
  expect(message).not.toContain(policyDisableHint(id, "requireIndependentReviewer"));
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

test("FIX 2: require_human_approval on + require_independent_reviewer OFF + a resolvable repo and a valid human approval PASSES", () => {
  const id = readyTask();
  const human = createPrincipal({ name: "alice", type: "human" });
  submitReview(getDb(), id, ctxFor("alice", human.id), { verdict: "approved" });

  setTaskPolicy(id, { requireHumanApproval: true, requireIndependentReviewer: false });
  expect(() => runDone(id)).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("FIX 2: both review-shaped flags on + an unresolvable repo names BOTH escape hatches", () => {
  const id = readyTask({ repo: "" });
  setTaskPolicy(id, { requireHumanApproval: true, requireIndependentReviewer: true });
  let message = "";
  try {
    runDone(id);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toContain(policyDisableHint(id, "requireIndependentReviewer"));
  expect(message).toContain(policyDisableHint(id, "requireHumanApproval"));
});

// --- composition + epic carve-out ---------------------------------------------------------------

test("two flags on and both violated produce BOTH problem lines in one thrown message", () => {
  const id = readyTask();
  fs.writeFileSync(path.join(repoDir, "scratch.txt"), "dirty\n");
  setTaskPolicy(id, { requireCleanWorktree: true, enforceRepoBinding: true });

  let message = "";
  try {
    runDone(id);
  } catch (err) {
    message = err instanceof Error ? err.message : String(err);
  }
  expect(message).toContain("uncommitted/untracked file(s)");
  expect(message).toContain("resolves to a different repo");
  expect(message).toContain(policyDisableHint(id, "requireCleanWorktree"));
  expect(message).toContain(policyDisableHint(id, "enforceRepoBinding"));
});

test("EPIC CARVE-OUT: role='epic' with ALL seven flags on and every condition violated still completes", () => {
  const epic = runNew("bug", {
    project: "photon",
    title: "Epic",
    description: "Epics skip the policy gates.",
    role: "epic",
    repo: repoDir,
  });
  // Violate everything the gates could check: dirty task repo, no verification evidence at all, no
  // review, a scope manifest that nothing matches, and a cwd that is not the task's checkout.
  runScopeSet(epic, { glob: "nothing-matches/**" });
  fs.writeFileSync(path.join(repoDir, "scratch.txt"), "dirty\n");
  runGitInit();
  setTaskPolicy(epic, allFlags(true));

  const { data, body } = loadTask(epic);
  updateTask(epic, { ...data, status: "ready_for_final_review" }, body, "move", {});
  expect(() => runDone(epic)).not.toThrow();
  expect(loadTask(epic).data.status).toBe("done");
});

// --- importFromMarkdown shares the same gate ----------------------------------------------------

test("importFromMarkdown with status: done hits the SAME policy gate as `aiqa done`", () => {
  const id = readyTask();
  fs.writeFileSync(path.join(repoDir, "scratch.txt"), "dirty\n");
  setTaskPolicy(id, { requireCleanWorktree: true });

  const filePath = path.join(tmpHome, "tasks", `${id}.md`);
  const raw = fs.readFileSync(filePath, "utf-8");
  fs.writeFileSync(filePath, raw.replace(/^status: .*$/m, "status: done"));

  expect(() => importFromMarkdown(id)).toThrow(/uncommitted\/untracked file\(s\)/);
});


test("self-reported verification cannot satisfy the passing verification policy", () => {
  const id = readyTask();
  setTaskPolicy(id, { requireVerificationSuccess: true });
  const head = execFileSync("git", ["-C", repoDir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  createVerificationRun(id, { command: "unexecuted", exitCode: 0, output: "", commitHash: head, created_at: new Date().toISOString() });
  expectBlockedNaming(id, "requireVerificationSuccess", () => runDone(id), /no passing verification run/);
});
