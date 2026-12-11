import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { formatTemplateShow, runTemplateSet, runTemplateShow } from "../../src/commands/template";
import { runNew } from "../../src/commands/new";
import { loadTask } from "../../src/core/store";
import { TASK_KINDS, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-template-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("set creates a template and show returns it", () => {
  const template = runTemplateSet({
    project: "web",
    type: "bug",
    risk: "high",
    criteria: "Repro steps documented;Fix verified in staging",
    testplan: "Manually reproduce the bug;Verify the fix resolves it",
    "regression-required": true,
  });
  expect(template.project).toBe("web");
  expect(template.type).toBe("bug");
  expect(template.risk).toBe("high");
  expect(template.criteria).toEqual(["Repro steps documented", "Fix verified in staging"]);
  expect(template.testplan).toEqual(["Manually reproduce the bug", "Verify the fix resolves it"]);
  expect(template.regressionRequired).toBe(true);

  const shown = runTemplateShow("web", "bug", "high");
  expect(shown).toEqual(template);
  expect(formatTemplateShow(shown)).toContain("Repro steps documented");
  expect(formatTemplateShow(shown)).toContain("Regression required: true");
});

test("set is an upsert: a later narrow call preserves fields set earlier", () => {
  runTemplateSet({ project: "web", type: "bug", risk: "high", criteria: "line1" });
  const updated = runTemplateSet({ project: "web", type: "bug", risk: "high", testplan: "line2" });
  expect(updated.criteria).toEqual(["line1"]);
  expect(updated.testplan).toEqual(["line2"]);
});

test("set requires at least one of --criteria, --testplan, --regression-required", () => {
  expect(() => runTemplateSet({ project: "web", type: "bug", risk: "high" })).toThrow(/requires at least one of/);
});

// The expected message is DERIVED from TASK_KINDS rather than re-hardcoding all eleven kind names:
// re-listing them here would just be a twelfth place for the vocabulary to drift.
test("set rejects an invalid --type", () => {
  expect(() => runTemplateSet({ project: "web", type: "chore", risk: "high", criteria: "x" })).toThrow(
    `--type must be one of: ${TASK_KINDS.join(", ")}`
  );
});

test("set accepts a Phase 10 kind the old three-type vocabulary would have rejected", () => {
  const template = runTemplateSet({ project: "web", type: "research", risk: "low", criteria: "Sources cited" });
  expect(template.type).toBe("research");
  expect(runTemplateShow("web", "research", "low")).toEqual(template);
});

test("set rejects an invalid --risk", () => {
  expect(() => runTemplateSet({ project: "web", type: "bug", risk: "extreme", criteria: "x" })).toThrow(
    "--risk must be one of: low, medium, high, regulated"
  );
});

test("set rejects a criteria line that tries to inject markdown", () => {
  expect(() =>
    runTemplateSet({ project: "web", type: "bug", risk: "high", criteria: "safe;## Test Result" })
  ).toThrow(/cannot contain markdown headings/);
});

test("show throws when no template matches", () => {
  expect(() => runTemplateShow("web", "bug", "high")).toThrow(
    "No template found for: project=web type=bug risk=high"
  );
});

test("aiqa new prefills Acceptance Criteria and Manual Test Plan from a matching template", () => {
  runTemplateSet({
    project: "web",
    type: "bug",
    risk: "high",
    criteria: "Repro steps documented;Fix verified in staging",
    testplan: "Manually reproduce the bug;Verify the fix resolves it",
    "regression-required": true,
  });

  const id = runNew("bug", { project: "web", title: "Login broken", description: "Cannot log in", risk: "high" });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("## Acceptance Criteria\n- [ ] Repro steps documented\n- [ ] Fix verified in staging");
  expect(raw).toContain(
    "## Manual Test Plan\n- [ ] Manually reproduce the bug\n- [ ] Verify the fix resolves it"
  );
  expect(raw).toContain("regression_required: true");
});

test("aiqa new lets an explicit --regression-required override the template's default", () => {
  runTemplateSet({ project: "web", type: "bug", risk: "high", criteria: "line1", "regression-required": true });
  const id = runNew("bug", {
    project: "web",
    title: "Login broken",
    description: "Cannot log in",
    risk: "high",
    "regression-required": "false",
  });
  const { data } = loadTask(id);
  expect(data.regression_required).toBe("false");
});

test("aiqa new with no matching template emits empty checklist sections", () => {
  // A template exists, but for a different risk -- must not match.
  runTemplateSet({ project: "web", type: "bug", risk: "high", criteria: "line1" });

  const id = runNew("bug", { project: "web", title: "T", description: "D", risk: "medium" });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("## Acceptance Criteria\n\n\n## Implementation Notes");
  expect(raw).toContain("## Manual Test Plan\n\n\n## Test Result");
  expect(raw).toContain("regression_required: false");
});

test("aiqa new with no template at all emits empty checklist sections", () => {
  const id = runNew("feature", { project: "unrelated", title: "T", description: "D" });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("## Acceptance Criteria\n\n\n## Implementation Notes");
  expect(raw).toContain("## Manual Test Plan\n\n\n## Test Result");
});
