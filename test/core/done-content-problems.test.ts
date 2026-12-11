import { test, expect } from "bun:test";
import { doneContentProblems } from "../../src/core/store";
import { nowIso, type TaskData } from "../../src/core/task";

// Fixture pattern matches test/core/done-epic.test.ts's `base()` helper.
function base(overrides: Partial<Omit<TaskData, "id">> = {}): TaskData {
  const at = nowIso();
  return {
    id: "QA-0001",
    type: "bug", project: "p", status: "backlog", risk: "medium",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
    ...overrides,
  };
}

const CHECKED_CRITERIA_NO_TEST_RESULT = "## Acceptance Criteria\n- [x] it works\n";

test("a general-workflow task (e.g. review) with checked criteria and no test result has no content-gate problems", () => {
  const data = base({ type: "review" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toEqual([]);
});

test("a general-workflow maintenance task with checked criteria and no test result has no content-gate problems", () => {
  const data = base({ type: "maintenance" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toEqual([]);
});

test("a development-workflow task with checked criteria and no test result still cannot reach done", () => {
  const data = base({ type: "bug" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toContain("latest test result is not a pass");
});

test("a development-workflow task whose latest result is a fail still cannot reach done", () => {
  const data = base({ type: "feature" });
  const body = `${CHECKED_CRITERIA_NO_TEST_RESULT}\n## Test Result\nResult: fail\n`;
  const problems = doneContentProblems(data, body, 0);
  expect(problems).toContain("latest test result is not a pass");
});

test("a development-workflow task with a passing test result has no test-result problem", () => {
  const data = base({ type: "regression" });
  const body = `${CHECKED_CRITERIA_NO_TEST_RESULT}\n## Test Result\nResult: pass\n`;
  const problems = doneContentProblems(data, body, 0);
  expect(problems).not.toContain("latest test result is not a pass");
});

// P1-2: `operations`, `communication`, and `finance` route to workflows whose pipelines also have
// no `ready_for_manual_test` stage (src/core/workflow.ts's PIPELINES), so they must be exempt from
// the test-result gate exactly like `general` -- previously only general (review/maintenance/
// research) and development (bug/feature/regression) kinds had coverage here.

test("a communication-workflow task with checked criteria and no test result has no content-gate problems", () => {
  const data = base({ type: "communication" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toEqual([]);
});

test("a finance-workflow task with checked criteria and no test result has no content-gate problems", () => {
  const data = base({ type: "finance" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toEqual([]);
});

test("an operations-workflow task with checked criteria and no test result has no content-gate problems", () => {
  const data = base({ type: "operations" });
  const problems = doneContentProblems(data, CHECKED_CRITERIA_NO_TEST_RESULT, 0);
  expect(problems).toEqual([]);
});

test("acceptance-criteria and regression checks still apply to a general-workflow task", () => {
  const data = base({ type: "research", regression_required: "true" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n- [ ] it works\n", 0);
  expect(problems).toContain("acceptance criteria not fully checked (0/1)");
  expect(problems).toContain("regression required but none recorded");
});

// QA-0858 / PC-0401: zero real acceptance-criteria items must never be a permanent block. An empty
// text-less checkbox is never counted by parseChecklist/countChecklist, so `total` stays 0 whether
// the section is genuinely empty or carries a legacy ghost line -- both cases must be vacuously
// satisfied, not treated as an unfillable error.

test("a genuinely empty Acceptance Criteria section produces no acceptance-criteria problem", () => {
  const data = base({ type: "review" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n", 0);
  expect(problems.some((p) => p.includes("acceptance criteria"))).toBe(false);
});

test("a legacy text-less checkbox left in Acceptance Criteria produces no acceptance-criteria problem", () => {
  const data = base({ type: "review" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n- [ ]\n", 0);
  expect(problems.some((p) => p.includes("acceptance criteria"))).toBe(false);
});

// P1-1: at high/regulated risk, zero recorded criteria is not vacuously satisfied -- it is a
// missing assurance, because the markdown projection is untrusted and its criteria lines can be
// deleted then re-imported (see test/commands/import.test.ts's deletion-path regression test).

test("a medium-risk task with zero acceptance criteria still has no acceptance-criteria problem", () => {
  const data = base({ type: "review", risk: "medium" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n", 0);
  expect(problems.some((p) => p.includes("acceptance criteria"))).toBe(false);
});

test("a high-risk task with zero acceptance criteria is blocked", () => {
  const data = base({ type: "review", risk: "high" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n", 0);
  expect(problems).toContain("no acceptance criteria recorded (required at high/regulated risk)");
});

test("a regulated-risk task with zero acceptance criteria is blocked", () => {
  const data = base({ type: "review", risk: "regulated" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n", 0);
  expect(problems).toContain("no acceptance criteria recorded (required at high/regulated risk)");
});

test("a bogus hand-edited risk value normalizes to medium, not the milder 'low' (coerceRisk contract)", () => {
  const data = base({ type: "review", risk: "bananas" });
  const problems = doneContentProblems(data, "## Acceptance Criteria\n", 0);
  // coerceRisk("bananas") -> "medium" (never "low"), so this does not block -- documents that a
  // garbage risk value cannot be used to DODGE the high/regulated gate by mistake, since "medium"
  // is the one value coerceRisk falls back to for anything it doesn't recognize.
  expect(problems.some((p) => p.includes("acceptance criteria"))).toBe(false);
});
