import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runFail } from "../../src/commands/fail";
import { runPass } from "../../src/commands/pass";
import { runRegressionAdd } from "../../src/commands/regression";
import { runAddCriterion } from "../../src/commands/criteria";
import { runDone } from "../../src/commands/done";
import { runVerify } from "../../src/commands/verify";
import { runGitInit } from "../../src/commands/git";
import { runGit } from "../../src/core/git";
import { readTask, taskFilePath, writeTask } from "../../src/core/task";
import { loadTask, updateTask } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-done-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function checkAcceptanceCriteria(id: string) {
  const { data, body } = loadTask(id);
  const updated = body.replace("- [ ]", "- [x] verified manually");
  updateTask(id, data, updated, "comment", {});
}

test("succeeds and sets status done when all gate conditions are met", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Done happy path." });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runDone(id);
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
  expect(body).toContain("done");
});

test("throws listing all unmet requirements when nothing is satisfied", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Done should list unmet gates.",
    "regression-required": true,
  });
  // A real, unchecked criterion is needed here: zero criteria is now vacuously satisfied (QA-0858),
  // so without one the "acceptance criteria" line below would no longer be part of the message.
  runAddCriterion(id, "a real criterion");
  expect(() => runDone(id)).toThrow(/status must be ready_for_final_review/);
  try {
    runDone(id);
  } catch (e) {
    const message = (e as Error).message;
    expect(message).toContain("acceptance criteria");
    expect(message).toContain("latest test result is not a pass");
    expect(message).toContain("regression");
  }
});

test("reaches done at medium risk with a legacy empty checkbox left in place, no markdown edit needed (QA-0858 / PC-0401)", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Legacy ghost checkbox must not block done.", risk: "medium" });
  const { data, body } = readTask(taskFilePath(id));
  // Simulate an existing task from before this fix: a text-less checkbox line sitting in the
  // Acceptance Criteria section. parseChecklist never counted it (checked or not), so it must not
  // block done either -- that's the whole guarantee this fix exists to provide. Explicitly at
  // `medium` risk: P1-1 (below) narrows this guarantee to NOT extend to high/regulated risk.
  const updated = body.replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [ ]\n");
  writeTask(taskFilePath(id), data, updated);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).not.toThrow();
  expect(readTask(taskFilePath(id)).data.status).toBe("done");
});

// P1-4: the previous test on this exact scenario ("throws when the only checked acceptance
// criterion is an empty checkbox with no text") was a manipulation-protection test -- it proved you
// cannot satisfy the gate by checking a text-less box. QA-0858's fix changed the vacuous-empty-
// section rule but must not have silently dropped that protection at high/regulated risk, where
// P1-1 above requires at least one REAL recorded criterion. These two tests restore that coverage.
test("a legacy empty checkbox left in place blocks done at high risk (manipulation protection, P1-1/P1-4)", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Empty checkbox must still block at high risk.", risk: "high" });
  const { data, body } = readTask(taskFilePath(id));
  const updated = body.replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x]\n");
  writeTask(taskFilePath(id), data, updated);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).toThrow(/no acceptance criteria recorded/);
});

test("a legacy empty checkbox left in place blocks done at regulated risk (manipulation protection, P1-1/P1-4)", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Empty checkbox must still block at regulated risk.", risk: "regulated" });
  const { data, body } = readTask(taskFilePath(id));
  const updated = body.replace("## Acceptance Criteria\n", "## Acceptance Criteria\n- [x]\n");
  writeTask(taskFilePath(id), data, updated);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).toThrow(/no acceptance criteria recorded/);
});

test("a task created with no --criteria and no template reaches done end-to-end (QA-0858 / PC-0401)", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "No criteria supplied at all." });
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runDone(id);
  expect(readTask(taskFilePath(id)).data.status).toBe("done");
});

test("throws when a real acceptance criterion is unchecked", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Unchecked acceptance blocks done." });
  runAddCriterion(id, "a real unchecked criterion");
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  expect(() => runDone(id)).toThrow(/acceptance criteria/);
});

test("throws when regression is required but missing", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Regression is required before done.",
    "regression-required": true,
  });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).toThrow(/regression/);
});

test("succeeds when regression required and provided", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Regression satisfied path.",
    "regression-required": true,
  });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runRegressionAdd(id, { manual: true, title: "Case" });
  runDone(id);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});

test("refuses done when the latest test result is a fail even though an earlier pass exists", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Latest fail must block done." });
  checkAcceptanceCriteria(id);
  runMove(id, "ready_for_manual_test");
  runPass(id, "looked fine at first");
  runMove(id, "ready_for_manual_test");
  runFail(id, "actually broken on retest");
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).toThrow(/latest test result is not a pass/);
});

// Stale-evidence detection (QA-0056): `aiqa done` warns (to stderr) when the task carries a stale
// verification run, but this is a warning, not a hard block -- verification runs are additional
// evidence layered on top of the required pass/fail gate above, not a required gate themselves, so
// a task that meets every other Definition-of-Done requirement can still be marked done even if one
// of its verification runs has gone stale in the meantime.

test("succeeds (with a console warning, not a thrown error) when the task's only verification run is stale", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Stale verification warns, doesn't block." });
  checkAcceptanceCriteria(id);
  runGitInit();

  // Record verification, then rewrite history (rebase/amend-style) so that commit is dropped.
  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "commit whose evidence will go stale"]);
  runVerify(id, { cmd: "echo will-go-stale" });
  runGit(["reset", "--hard", "HEAD~1"]);
  fs.writeFileSync(path.join(tmpHome, "rewrite.txt"), "rewritten\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "diverging commit that supersedes it"]);

  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    expect(() => runDone(id)).not.toThrow();
  } finally {
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("stale verification run"))).toBe(true);
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("done");
});

test("succeeds with no stale-evidence warning when the task's verification run is still fresh", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Fresh verification stays quiet." });
  checkAcceptanceCriteria(id);
  runGitInit();
  runVerify(id, { cmd: "echo still-fresh" });
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    runDone(id);
  } finally {
    console.error = originalError;
  }

  expect(warnings.some((args) => String(args[0]).includes("stale verification run"))).toBe(false);
});

test("done on a backlog ticket names the full move/pass/move/done sequence and says verify is only evidence", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Agent ran verify and expects done to work." });
  let message = "";
  try {
    runDone(id);
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message).toContain(`aiqa move ${id} ready_for_manual_test`);
  expect(message).toContain(`aiqa pass ${id} --note`);
  expect(message).toContain(`aiqa move ${id} ready_for_final_review`);
  expect(message).toContain(`aiqa done ${id}`);
  expect(message).toContain("aiqa verify");
  expect(message).toContain("evidence");
});

test("done refusal for a different problem (unchecked criterion at final review) gets no sequence hint", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Unchecked criterion only." });
  runAddCriterion(id, "a real unchecked criterion");
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  let message = "";
  try {
    runDone(id);
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message).toContain("acceptance criteria");
  expect(message).not.toContain("aiqa pass");
});
