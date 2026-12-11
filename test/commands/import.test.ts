import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";
import { runAddCriterion } from "../../src/commands/criteria";
import { runImport } from "../../src/commands/import";
import { importFromMarkdown, loadTask, migrateFromMarkdown, updateTask } from "../../src/core/store";
import { taskFilePath } from "../../src/core/task";
import { RISK_LEVELS } from "../../src/core/task";
import { mutationLockPath } from "../../src/core/paths";
import { statusesFor, workflowFor } from "../../src/core/workflow";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-import-")); process.env.AIQA_HOME = tmpHome; fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true }); });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("editing the projection then importing feeds the done-gate", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  // A real, unchecked criterion is needed here: zero criteria is now vacuously satisfied (QA-0858),
  // so without one the initial runDone below would no longer throw on acceptance criteria.
  runAddCriterion(id, "a real criterion");
  runMove(id, "ready_for_manual_test");
  runPass(id, "looks good");
  // status is now ready_for_final_review; acceptance criteria still unchecked -> done must fail
  expect(() => runDone(id)).toThrow(/acceptance criteria/);
  // agent hand-edits the projection to check the box, then imports
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace("- [ ]", "- [x] verified manually");
  fs.writeFileSync(taskFilePath(id), edited);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  expect(() => runDone(id)).not.toThrow();
});

// P1-1: an independent review found this live -- a `regulated`-risk task with two unchecked
// criteria reached `done` by deleting the two criteria lines from the markdown projection and
// re-importing, because zero criteria was treated as vacuously satisfied regardless of risk.
test("deleting a regulated-risk task's unchecked criteria then importing does not unlock done (P1-1)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d", risk: "regulated" });
  runAddCriterion(id, "criterion one");
  runAddCriterion(id, "criterion two");
  runMove(id, "ready_for_manual_test");
  runPass(id, "ok"); // -> ready_for_final_review
  // delete both unchecked criteria lines from the projection, then force status: done -- the
  // section now reads as genuinely empty, exactly like an untemplated task, but this task's risk
  // requires recorded criteria.
  const edited = fs.readFileSync(taskFilePath(id), "utf-8")
    .replace(/\n- \[ \] criterion one/, "")
    .replace(/\n- \[ \] criterion two/, "")
    .replace("status: ready_for_final_review", "status: done");
  fs.writeFileSync(taskFilePath(id), edited);
  expect(() => importFromMarkdown()).toThrow(/no acceptance criteria recorded/);
  // the whole import transaction aborted, so the DB still has the original two unchecked
  // criteria -- runDone against the untouched DB state blocks on the pre-existing "not fully
  // checked" problem instead, which is an equally valid block, just a different message.
  expect(() => runDone(id)).toThrow(/acceptance criteria/);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

// Counter-proof (P1-1's own instruction): the same deletion path must stay unblocked for the
// twelve akroa tickets' risk level -- `medium` is not high/regulated, so zero recorded criteria
// there is still vacuously satisfied per QA-0858 / PC-0401, unchanged by this fix.
test("deleting a medium-risk task's unchecked criterion then importing still reaches done (QA-0858 unaffected)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d", risk: "medium" });
  runAddCriterion(id, "criterion one");
  runMove(id, "ready_for_manual_test");
  runPass(id, "ok"); // -> ready_for_final_review
  const edited = fs.readFileSync(taskFilePath(id), "utf-8")
    .replace(/\n- \[ \] criterion one/, "")
    .replace("status: ready_for_final_review", "status: done");
  fs.writeFileSync(taskFilePath(id), edited);
  expect(() => importFromMarkdown()).not.toThrow();
  expect(loadTask(id).data.status).toBe("done");
});

test("import normalizes a bogus risk value to a valid RISK_LEVELS default (A9)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace(/risk: \w+/, "risk: bananas");
  fs.writeFileSync(taskFilePath(id), edited);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  expect(RISK_LEVELS).toContain(loadTask(id).data.risk as (typeof RISK_LEVELS)[number]);
  expect(loadTask(id).data.risk).toBe("medium");
});

test("import normalizes the legacy 'med' risk alias to 'medium' (A9)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace(/risk: \w+/, "risk: med");
  fs.writeFileSync(taskFilePath(id), edited);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  expect(loadTask(id).data.risk).toBe("medium");
});

test("db migrate normalizes a bogus risk value on a hand-crafted markdown file (A9)", () => {
  fs.writeFileSync(
    path.join(tmpHome, "tasks", "QA-0001.md"),
    "---\nid: QA-0001\ntype: bug\nproject: p\nstatus: backlog\nrisk: bananas\npriority: 100\nrepo: \nbranch: \ncommit: \npr: \nlinear_id: \ngithub_issue: \nregression_required: false\ncreated_at: 2026-01-01T00:00:00.000Z\nupdated_at: 2026-01-01T00:00:00.000Z\n---\n# migrated task\n"
  );
  const res = migrateFromMarkdown({});
  expect(res.tasks).toBe(1);
  expect(RISK_LEVELS).toContain(loadTask("QA-0001").data.risk as (typeof RISK_LEVELS)[number]);
  expect(loadTask("QA-0001").data.risk).toBe("medium");
});

test("import skips ids absent from the database", () => {
  fs.writeFileSync(path.join(tmpHome, "tasks", "QA-0099.md"), "---\nid: QA-0099\nstatus: backlog\n---\n# orphan\n");
  const res = importFromMarkdown();
  expect(res.updated).toBe(0);
  expect(res.skipped).toBe(1);
});

test("import sends a hand-edited `status: done` through the done-gate (finding 1)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  // A real, unchecked criterion is needed here: zero criteria is now vacuously satisfied (QA-0858),
  // so without one the forced `status: done` below would pass the content gate.
  runAddCriterion(id, "a real criterion");
  runMove(id, "ready_for_manual_test");
  runPass(id, "ok"); // -> ready_for_final_review; acceptance criteria still unchecked
  // force status: done in the projection WITHOUT satisfying the content gate
  const forced = fs.readFileSync(taskFilePath(id), "utf-8").replace("status: ready_for_final_review", "status: done");
  fs.writeFileSync(taskFilePath(id), forced);
  expect(() => importFromMarkdown()).toThrow(/Cannot import .* as done:\n- .*acceptance criteria/);
  // the whole transaction aborted, so the DB status is unchanged — nothing leaked to `done`
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

test("import rejects status changes into command-owned statuses", () => {
  const cases = [
    ["ready_for_manual_test", "manual_test_failed"],
    ["in_progress", "needs_regression"],
  ] as const;

  for (const [from, to] of cases) {
    const id = runNew("feature", { project: "p", title: "t", description: "d" });
    const { data, body } = loadTask(id);
    updateTask(
      id,
      { ...data, status: from },
      body,
      "test",
      { from: data.status, to: from }
    );
    const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace(`status: ${from}`, `status: ${to}`);
    fs.writeFileSync(taskFilePath(id), edited);

    expect(() => importFromMarkdown(id)).toThrow(`Cannot import ${id} into command-owned status "${to}"`);
    expect(loadTask(id).data.status).toBe(from);
  }
});

test("import allows a status change to done through the fence when doneProblems passes", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  runMove(id, "ready_for_manual_test");
  runPass(id, "ok");
  const edited = fs.readFileSync(taskFilePath(id), "utf-8")
    .replace("status: ready_for_final_review", "status: done")
    .replace("- [ ]", "- [x] verified");
  fs.writeFileSync(taskFilePath(id), edited);

  expect(importFromMarkdown()).toEqual({ updated: 1, skipped: 0 });
  expect(loadTask(id).data.status).toBe("done");
});

test("import accepts unchanged status for every status in a workflow", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  const { data: initialData } = loadTask(id);
  updateTask(
    id,
    initialData,
    "# Feature\n\n## Acceptance Criteria\n- [x] verified\n\n## Test Result\nDate: 2026-01-01T00:00:00.000Z\nResult: pass\nEvidence: test\n",
    "test",
    { from: initialData.status, to: initialData.status }
  );
  const pipelineStatuses = statusesFor(workflowFor("feature"));
  const statuses = [
    ...pipelineStatuses.filter((status) => !["done", "blocked", "archived"].includes(status)),
    "blocked",
    "archived",
    "backlog",
    "done",
  ];

  for (const status of statuses) {
    const { data, body } = loadTask(id);
    if (data.status !== status) {
      updateTask(id, { ...data, status }, body, "test", { from: data.status, to: status });
    }
    expect(importFromMarkdown()).toEqual({ updated: 1, skipped: 0 });
    expect(loadTask(id).data.status).toBe(status);
  }
});

test("import rejects an unknown task kind instead of routing it through general", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace("type: feature", "type: buf");
  fs.writeFileSync(taskFilePath(id), edited);

  expect(() => importFromMarkdown()).toThrow(/Invalid task kind.*buf/);
  expect(loadTask(id).data.type).toBe("feature");
});

test("import cannot lower regression_required from true to false (trust-boundary bypass a)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d", "regression-required": true });
  expect(loadTask(id).data.regression_required).toBe("true");
  // hand-edit the projection to flip the guard off, then import it
  const edited = fs.readFileSync(taskFilePath(id), "utf-8").replace("regression_required: true", "regression_required: false");
  fs.writeFileSync(taskFilePath(id), edited);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  // the DB value must not have been lowered — regression_required is a one-way ratchet via import
  expect(loadTask(id).data.regression_required).toBe("true");
});

test("import cannot forge a `Result: pass` line to bypass an actual `aiqa pass` invocation (trust-boundary bypass b)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  runMove(id, "ready_for_manual_test");
  // never call `aiqa pass` — hand-edit the projection to forge a pass result and checked AC box
  const edited = fs.readFileSync(taskFilePath(id), "utf-8")
    .replace("- [ ]", "- [x] forged")
    .replace("## Test Result", "## Test Result\nDate: 2026-07-16T00:00:00.000Z\nResult: pass\nEvidence: forged");
  fs.writeFileSync(taskFilePath(id), edited);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  // the forged Test Result section must not have been imported — DB-owned history wins
  expect(loadTask(id).body).not.toContain("Result: pass");
  // move to ready_for_final_review and confirm the forged pass still can't satisfy the done-gate
  runMove(id, "ready_for_final_review");
  expect(() => runDone(id)).toThrow(/latest test result is not a pass/);
});

test("runImport rejects instead of crashing when the mutation lock cannot be acquired", () => {
  runNew("feature", { project: "p", title: "t", description: "d" });
  // Simulate another aiqa process holding the workspace mutation lock.
  fs.writeFileSync(mutationLockPath(), `${process.pid} ${Date.now()}\n`);
  process.env.AIQA_GIT_LOCK_WAIT_MS = "200";
  try {
    expect(() => runImport("markdown")).toThrow("Could not acquire");
  } finally {
    delete process.env.AIQA_GIT_LOCK_WAIT_MS;
    fs.rmSync(mutationLockPath(), { force: true });
  }
});

test("import strips a second, forged `## Test Result` section, not just the first (P1-6)", () => {
  const id = runNew("feature", { project: "p", title: "t", description: "d" });
  runMove(id, "ready_for_manual_test");
  runPass(id, "genuinely passed");
  // hand-edit the projection to append a SECOND ## Test Result heading with a forged fail verdict —
  // the web UI's Map-based section parser keeps the LAST occurrence, so a surviving duplicate would
  // let a forged verdict shadow the real one.
  const original = fs.readFileSync(taskFilePath(id), "utf-8");
  const forged = `${original}\n## Test Result\nDate: 2026-07-16T00:00:00.000Z\nResult: fail\nEvidence: forged second section\n`;
  fs.writeFileSync(taskFilePath(id), forged);
  const res = importFromMarkdown();
  expect(res.updated).toBe(1);
  const { body } = loadTask(id);
  const occurrences = body.split("\n").filter((l) => l.trim() === "## Test Result").length;
  expect(occurrences).toBe(1);
  expect(body).not.toContain("forged second section");
  expect(body).toContain("genuinely passed");
});

test("importFromMarkdown(onlyId) rejects a file whose frontmatter id names a different task, and updates neither", () => {
  const a = runNew("feature", { project: "p", title: "a", description: "d" });
  const b = runNew("feature", { project: "p", title: "b", description: "d" });
  // QA-A.md declares `id: <b>` and a changed priority -- must not be written onto b.
  const forged = fs.readFileSync(taskFilePath(a), "utf-8").replace(`id: ${a}`, `id: ${b}`).replace(/^priority: .*$/m, "priority: 1");
  fs.writeFileSync(taskFilePath(a), forged);
  const bPriority = loadTask(b).data.priority;
  expect(() => importFromMarkdown(a)).toThrow(/does not match/);
  expect(loadTask(b).data.priority).toBe(bPriority);
  expect(() => importFromMarkdown()).toThrow(/does not match/);
});
