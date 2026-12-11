import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { createTask, taskSummaries } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;
function base() {
  const at = nowIso();
  return { type: "bug" as const, project: "photon", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at };
}
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-sum-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("taskSummaries returns metadata plus the title parsed from the body", () => {
  const id = createTask(base(), "# Fix the login bug\n\n## Context\nx\n", { type: "bug" });
  const rows = taskSummaries();
  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe(id);
  expect(rows[0].title).toBe("Fix the login bug");
  expect(rows[0].status).toBe("backlog");
});

test("taskSummaries filters by status", () => {
  createTask(base(), "# A\n", { type: "bug" });
  createTask({ ...base(), status: "in_progress" }, "# B\n", { type: "bug" });
  expect(taskSummaries({ status: "in_progress" }).map((r) => r.title)).toEqual(["B"]);
});
