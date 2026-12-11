import { test, expect } from "bun:test";
import {
  buildTaskTemplate,
  coerceTaskData,
  DEFAULT_PRIORITY,
  readTask,
  sortTasksByPriority,
  writeTask,
  type TaskData,
} from "../src/core/task";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

function sampleData(overrides: Partial<TaskData> = {}): TaskData {
  return {
    id: "QA-0001",
    type: "bug",
    project: "photon",
    status: "backlog",
    risk: "high",
    priority: DEFAULT_PRIORITY,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "true",
    created_at: "2026-07-07T00:00:00.000Z",
    updated_at: "2026-07-07T00:00:00.000Z",
    parent_id: null,
    role: "task",
    ...overrides,
  };
}

test("buildTaskTemplate produces a file with all required sections", () => {
  const md = buildTaskTemplate(
    sampleData(),
    "PROD-1 matches PROD-12",
    "Search should only match exact token boundaries."
  );
  expect(md).toContain("id: QA-0001");
  expect(md).toContain("priority: 100");
  expect(md).toContain("# PROD-1 matches PROD-12");
  expect(md).toContain("## Context\nSearch should only match exact token boundaries.");
  expect(md).toContain("## Acceptance Criteria");
  expect(md).toContain("## Implementation Notes");
  expect(md).toContain("## Manual Test Plan");
  expect(md).toContain("## Test Result");
  expect(md).toContain("## Regression");
  expect(md).toContain("## Comments");
  expect(md).toContain("## Evidence");
  expect(md).toContain("## Links");
  expect(md).toContain("## History");
});

test("writeTask then readTask round-trips data and stamps updated_at", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0001.md");
  const data = sampleData();
  const body = buildTaskTemplate(data, "Title", "Description").split("---\n").slice(2).join("---\n");
  writeTask(tmpFile, data, body);
  const { data: readData, body: readBody } = readTask(tmpFile);
  expect(readData.id).toBe("QA-0001");
  expect(readData.status).toBe("backlog");
  expect(readData.priority).toBe(100);
  expect(readBody).toContain("# Title");
  expect(readBody).toContain("Description");
  expect(readData.updated_at).not.toBe("2026-07-07T00:00:00.000Z");
});

test("readTask throws on a corrupted/unknown status", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0001.md");
  const data = sampleData({ status: "not_a_real_status" });
  writeTask(tmpFile, data, "# Title\n");
  expect(() => readTask(tmpFile)).toThrow("Invalid status in QA-0001: not_a_real_status");
});

test("readTask throws when id is missing", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "broken.md");
  fs.writeFileSync(tmpFile, "---\nstatus: backlog\n---\n# Title\n");
  expect(() => readTask(tmpFile)).toThrow("Task file missing id");
});

test("readTask defaults priority to 100 when the frontmatter has no priority field (legacy tasks)", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0002.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0002\nstatus: backlog\n---\n# Legacy Title\n");
  const { data } = readTask(tmpFile);
  expect(data.priority).toBe(100);
});

test("readTask defaults every other missing TaskData field to an empty string (legacy tasks)", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0003.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0003\nstatus: backlog\n---\n# Legacy Title\n");
  const { data } = readTask(tmpFile);
  expect(data.type as string).toBe("");
  expect(data.project).toBe("");
  // risk (unlike the other legacy string fields) is normalized to a valid RISK_LEVELS value
  // rather than left as "", since it has no DB CHECK constraint to fail loudly at insert (A9).
  expect(data.risk).toBe("medium");
  expect(data.repo).toBe("");
  expect(data.branch).toBe("");
  expect(data.commit).toBe("");
  expect(data.pr).toBe("");
  expect(data.linear_id).toBe("");
  expect(data.github_issue).toBe("");
  expect(data.regression_required).toBe("");
  expect(data.created_at).toBe("");
  expect(data.updated_at).toBe("");
  // parent_id and role (unlike the other legacy string fields) are normalized to typed defaults
  // rather than left as "": parent_id is a DB foreign key, and "" would either violate it or
  // silently match a real row keyed on "" (A9); role has a NOT NULL CHECK constraint.
  expect(data.parent_id).toBeNull();
  expect(data.role).toBe("task");
});

test("coerceTaskData normalizes an empty-string parent_id to null rather than leaving it \"\"", () => {
  const data = coerceTaskData({ id: "QA-0008", status: "backlog", parent_id: "" });
  expect(data.parent_id).toBeNull();
});

test("coerceTaskData preserves a real parent_id", () => {
  const data = coerceTaskData({ id: "QA-0009", status: "backlog", parent_id: "QA-0001" });
  expect(data.parent_id).toBe("QA-0001");
});

test("coerceTaskData defaults role to \"task\" when absent or unrecognized", () => {
  expect(coerceTaskData({ id: "QA-0010", status: "backlog" }).role).toBe("task");
  expect(coerceTaskData({ id: "QA-0011", status: "backlog", role: "bogus" }).role).toBe("task");
});

test("coerceTaskData preserves role \"epic\"", () => {
  expect(coerceTaskData({ id: "QA-0012", status: "backlog", role: "epic" }).role).toBe("epic");
});

test("readTask normalizes the legacy risk alias \"med\" to \"medium\"", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0004.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0004\nstatus: backlog\nrisk: med\n---\n# Title\n");
  const { data } = readTask(tmpFile);
  expect(data.risk).toBe("medium");
});

test("readTask normalizes an unrecognized risk value to \"medium\" rather than failing loudly", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0005.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0005\nstatus: backlog\nrisk: extreme\n---\n# Title\n");
  const { data } = readTask(tmpFile);
  expect(data.risk).toBe("medium");
});

test("readTask throws on a priority that is not a plain round-trippable integer literal", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0006.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0006\nstatus: backlog\npriority: 1e21\n---\n# Title\n");
  expect(() => readTask(tmpFile)).toThrow("Invalid priority in");
});

test("readTask throws on a non-numeric priority string", () => {
  const tmpFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-")), "QA-0007.md");
  fs.writeFileSync(tmpFile, "---\nid: QA-0007\nstatus: backlog\npriority: abc\n---\n# Title\n");
  expect(() => readTask(tmpFile)).toThrow("Invalid priority in");
});

test("comparePriority sorts lower priority numbers first, tie-breaking on created_at", () => {
  const older = sampleData({ id: "QA-0001", priority: 100, created_at: "2026-01-01T00:00:00.000Z" });
  const newer = sampleData({ id: "QA-0002", priority: 100, created_at: "2026-01-02T00:00:00.000Z" });
  const urgent = sampleData({ id: "QA-0003", priority: 1, created_at: "2026-01-03T00:00:00.000Z" });
  const sorted = sortTasksByPriority([newer, older, urgent]);
  expect(sorted.map((t) => t.id)).toEqual(["QA-0003", "QA-0001", "QA-0002"]);
});

test("comparePriority uses created_at even when updated_at would suggest the opposite order", () => {
  const older = sampleData({
    id: "QA-0001",
    priority: 100,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-06-01T00:00:00.000Z",
  });
  const newer = sampleData({
    id: "QA-0002",
    priority: 100,
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });
  const sorted = sortTasksByPriority([newer, older]);
  expect(sorted.map((t) => t.id)).toEqual(["QA-0001", "QA-0002"]);
});

test("sortTasksByPriority does not mutate its input", () => {
  const a = sampleData({ id: "QA-0001", priority: 5 });
  const b = sampleData({ id: "QA-0002", priority: 1 });
  const input = [a, b];
  sortTasksByPriority(input);
  expect(input).toEqual([a, b]);
});
