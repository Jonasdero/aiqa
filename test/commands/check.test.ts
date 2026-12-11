import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runCheck, isCheckSection } from "../../src/commands/check";
import { createTask, loadTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }

beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-check-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("toggles the acceptance criteria checkbox at the given index", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n- [ ] second\n", { type: "bug" });
  runCheck(id, "acceptance", 1);
  const body = loadTask(id).body;
  expect(body.split("## Acceptance Criteria")[1].split("##")[0]).toContain("- [ ] first\n- [x] second");
});

test("toggles the manual test plan checkbox at the given index", () => {
  const id = createTask(base(), "# T\n\n## Manual Test Plan\n- [ ] step one\n", { type: "bug" });
  runCheck(id, "test-plan", 0);
  const body = loadTask(id).body;
  expect(body.split("## Manual Test Plan")[1].split("##")[0]).toContain("- [x] step one");
});

test("toggling twice returns to unchecked", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n", { type: "bug" });
  runCheck(id, "acceptance", 0);
  runCheck(id, "acceptance", 0);
  const body = loadTask(id).body;
  expect(body.split("## Acceptance Criteria")[1].split("##")[0]).toContain("- [ ] first");
});

test("throws when the task does not exist", () => {
  expect(() => runCheck("QA-9999", "acceptance", 0)).toThrow("Task not found: QA-9999");
});

test("throws for an out-of-range index", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n", { type: "bug" });
  expect(() => runCheck(id, "acceptance", 5)).toThrow();
});

test("isCheckSection accepts only the known sections", () => {
  expect(isCheckSection("acceptance")).toBe(true);
  expect(isCheckSection("test-plan")).toBe(true);
  expect(isCheckSection("bogus")).toBe(false);
});
