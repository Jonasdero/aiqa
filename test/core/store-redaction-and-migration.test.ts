import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { createPrincipal } from "../../src/core/principals";
import { addTaskLink, listTaskLinks, removeTaskLink } from "../../src/core/task-links";
import { createTask, importFromMarkdown, loadTask, migrateFromMarkdown } from "../../src/core/store";
import { DEFAULT_PRIORITY, nowIso, taskFilePath, type TaskData } from "../../src/core/task";

let tmpHome = "";

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-store-redaction-migration-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function fields(overrides: Partial<Omit<TaskData, "id">> = {}): Omit<TaskData, "id"> {
  const at = nowIso();
  return {
    type: "bug",
    project: "p",
    status: "backlog",
    risk: "medium",
    priority: DEFAULT_PRIORITY,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: at,
    updated_at: at,
    ...overrides,
  };
}

test("task-link matching keys stay verbatim across add, duplicate detection, and removal", () => {
  const id = createTask(fields(), "# Task\n", { type: "bug" });
  const externalIds = ["api_first-provider-id-1234567890", "api_second-provider-id-1234567890"];

  addTaskLink(getDb(), id, { system: "provider", relation: "issue", externalId: externalIds[0] });
  addTaskLink(getDb(), id, { system: "provider", relation: "issue", externalId: externalIds[1] });

  expect(listTaskLinks(getDb(), id).map((link) => link.externalId)).toEqual(externalIds);
  expect(removeTaskLink(getDb(), id, { system: "provider", relation: "issue", externalId: externalIds[1] }).externalId)
    .toBe(externalIds[1]);
  expect(listTaskLinks(getDb(), id).map((link) => link.externalId)).toEqual([externalIds[0]]);
});

test("markdown import persists redacted project, branch, and commit values", () => {
  const id = createTask(fields({ project: "safe-project", branch: "main", commit: "safe-commit" }), "# Task\n", { type: "bug" });
  const edited = fs.readFileSync(taskFilePath(id), "utf8")
    .replace("project: safe-project", "project: api_project-secret-marker-123456")
    .replace("branch: main", "branch: api_branch-secret-marker-123456")
    .replace("commit: safe-commit", "commit: api_commit-secret-marker-123456");
  fs.writeFileSync(taskFilePath(id), edited);

  expect(importFromMarkdown()).toEqual({ updated: 1, skipped: 0 });
  expect(loadTask(id).data).toMatchObject({
    project: "[REDACTED]",
    branch: "[REDACTED]",
    commit: "[REDACTED]",
  });
});

test("force markdown migration clears all task children and restores a safe status and zone", () => {
  const id = createTask(fields(), "# Task\n", { type: "bug" }, undefined, "finance");
  const principal = createPrincipal({ name: "migration-reviewer", type: "agent" });
  const db = getDb();
  db.query(
    "INSERT INTO reviews (id, seq, task_id, reviewer_principal_id, reviewer_actor, reviewed_commit, reviewed_diff_hash, verdict, findings, created_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
  ).run("REV-0001", 1, id, principal.id, "reviewer", "commit", "diff", "approved", "{}", nowIso());

  const edited = fs.readFileSync(taskFilePath(id), "utf8").replace("status: backlog", "status: done");
  fs.writeFileSync(taskFilePath(id), edited);

  expect(migrateFromMarkdown({ force: true })).toMatchObject({ tasks: 1, regressions: 0 });
  const migrated = getDb().query("SELECT status, zone FROM tasks WHERE id=?").get(id) as { status: string; zone: string };
  expect(migrated).toEqual({ status: "backlog", zone: "finance" });
  expect(getDb().query("SELECT COUNT(*) AS count FROM reviews").get()).toEqual({ count: 0 });
});
