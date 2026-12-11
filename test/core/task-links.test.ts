import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import {
  DuplicateTaskLinkError,
  MAX_TASK_LINK_EXTERNAL_ID_LENGTH,
  MAX_TASK_LINK_METADATA_LENGTH,
  MAX_TASK_LINK_URL_LENGTH,
  addTaskLink,
  listTaskLinks,
  removeTaskLink,
} from "../../src/core/task-links";
import { createTask, deleteProject, deleteTask, loadTask, migrateFromMarkdown, updateTask } from "../../src/core/store";
import { DEFAULT_PRIORITY, nowIso, taskFilePath, type TaskData } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-links-"));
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

function task(overrides: Partial<Omit<TaskData, "id">> = {}): string {
  return createTask(fields(overrides), "# Linked task\n", { type: "bug" });
}

test("task links add, list, and remove round trip", () => {
  const taskId = task();
  const db = getDb();
  const added = addTaskLink(db, taskId, {
    system: "github",
    relation: "pull-request",
    externalId: "123",
    url: "https://example.test/pull/123",
    metadata: '{"repository":"owner/repo"}',
  });

  expect(added).toMatchObject({
    taskId,
    system: "github",
    relation: "pull-request",
    externalId: "123",
    url: "https://example.test/pull/123",
    metadata: '{"repository":"owner/repo"}',
  });
  expect(listTaskLinks(db, taskId)).toEqual([added]);
  expect(removeTaskLink(db, taskId, { system: "github", relation: "pull-request", externalId: "123" })).toEqual(added);
  expect(listTaskLinks(db, taskId)).toEqual([]);
});

test("duplicate task link is rejected with a clean domain error", () => {
  const taskId = task();
  const db = getDb();
  const input = { system: "linear", relation: "issue", externalId: "LIN-42" };
  addTaskLink(db, taskId, input);

  expect(() => addTaskLink(db, taskId, input)).toThrow(DuplicateTaskLinkError);
  expect(() => addTaskLink(db, taskId, input)).toThrow("Task link already exists");
  try {
    addTaskLink(db, taskId, input);
  } catch (error) {
    expect(String(error)).not.toContain("UNIQUE constraint failed");
  }
});

test("task link slugs and metadata JSON are validated before storage", () => {
  const taskId = task();
  const db = getDb();

  expect(() => addTaskLink(db, taskId, { system: "GitHub", relation: "issue", externalId: "1" })).toThrow(
    "system must be a slug"
  );
  expect(() => addTaskLink(db, taskId, { system: "github", relation: "pull_request", externalId: "1" })).toThrow(
    "relation must be a slug"
  );
  expect(() =>
    addTaskLink(db, taskId, { system: "github", relation: "issue", externalId: "1", metadata: "{broken" })
  ).toThrow("metadata must be valid JSON");
  expect(listTaskLinks(db, taskId)).toEqual([]);
});

test("task link field caps accept boundaries and reject overlong values without writes", () => {
  const taskId = task();
  const db = getDb();
  const count = () => db.query("SELECT COUNT(*) AS count FROM task_links").get();
  const externalIdAtLimit = "x".repeat(MAX_TASK_LINK_EXTERNAL_ID_LENGTH);
  addTaskLink(db, taskId, { system: "github", relation: "issue", externalId: externalIdAtLimit });
  expect(listTaskLinks(db, taskId)[0]?.externalId).toHaveLength(MAX_TASK_LINK_EXTERNAL_ID_LENGTH);
  const rowsBeforeExternalIdRejection = count();
  expect(() =>
    addTaskLink(db, taskId, {
      system: "github",
      relation: "issue",
      externalId: `${externalIdAtLimit}x`,
    })
  ).toThrow(`external_id exceeds the ${MAX_TASK_LINK_EXTERNAL_ID_LENGTH} character limit`);
  expect(count()).toEqual(rowsBeforeExternalIdRejection);

  const urlPrefix = "https://example.test/";
  const urlAtLimit = urlPrefix + "u".repeat(MAX_TASK_LINK_URL_LENGTH - urlPrefix.length);
  addTaskLink(db, taskId, { system: "github", relation: "issue", externalId: "url-boundary", url: urlAtLimit });
  expect(listTaskLinks(db, taskId)[1]?.url).toHaveLength(MAX_TASK_LINK_URL_LENGTH);
  const rowsBeforeUrlRejection = count();
  expect(() =>
    addTaskLink(db, taskId, {
      system: "github",
      relation: "issue",
      externalId: "url-rejection",
      url: `${urlAtLimit}u`,
    })
  ).toThrow(`url exceeds the ${MAX_TASK_LINK_URL_LENGTH} character limit`);
  expect(count()).toEqual(rowsBeforeUrlRejection);

  const metadataAtLimit = JSON.stringify("m".repeat(MAX_TASK_LINK_METADATA_LENGTH - 2));
  addTaskLink(db, taskId, {
    system: "github",
    relation: "issue",
    externalId: "metadata-boundary",
    metadata: metadataAtLimit,
  });
  expect(listTaskLinks(db, taskId)[2]?.metadata).toHaveLength(MAX_TASK_LINK_METADATA_LENGTH);
  const rowsBeforeMetadataRejection = count();
  expect(() =>
    addTaskLink(db, taskId, {
      system: "github",
      relation: "issue",
      externalId: "metadata-rejection",
      metadata: JSON.stringify("m".repeat(MAX_TASK_LINK_METADATA_LENGTH - 1)),
    })
  ).toThrow(`metadata exceeds the ${MAX_TASK_LINK_METADATA_LENGTH} character limit`);
  expect(count()).toEqual(rowsBeforeMetadataRejection);
});

test("task link events contain metadata-only identity fields and exclude url and metadata contents", () => {
  const taskId = task();
  const db = getDb();
  const secretUrl = "https://example.test/private?token=url-secret-marker";
  const secretMetadata = '{"credential":"metadata-secret-marker"}';
  addTaskLink(db, taskId, {
    system: "paperless",
    relation: "document",
    externalId: "doc-7",
    url: secretUrl,
    metadata: secretMetadata,
  });
  removeTaskLink(db, taskId, { system: "paperless", relation: "document", externalId: "doc-7" });

  const dump = db.query("SELECT * FROM events ORDER BY rowid").all();
  const serialized = JSON.stringify(dump);
  expect(serialized).not.toContain(secretUrl);
  expect(serialized).not.toContain("url-secret-marker");
  expect(serialized).not.toContain(secretMetadata);
  expect(serialized).not.toContain("metadata-secret-marker");

  const linkDetails = (dump as Array<{ command: string; detail: string }>)
    .filter((row) => row.command === "link.add" || row.command === "link.remove")
    .map((row) => ({ command: row.command, detail: JSON.parse(row.detail) }));
  expect(linkDetails).toEqual([
    { command: "link.add", detail: { task_id: taskId, system: "paperless", relation: "document", external_id: "doc-7" } },
    { command: "link.remove", detail: { task_id: taskId, system: "paperless", relation: "document", external_id: "doc-7" } },
  ]);
});

test("deleteTask removes task links before deleting the task row", () => {
  const taskId = task();
  addTaskLink(getDb(), taskId, { system: "todoist", relation: "task", externalId: "todo-1" });

  expect(() => deleteTask(taskId)).not.toThrow();
  expect(getDb().query("SELECT COUNT(*) AS count FROM task_links WHERE task_id=?").get(taskId)).toEqual({ count: 0 });
});

test("deleteProject removes task links through the shared deletion helper", () => {
  const doomed = task({ project: "gone" });
  const kept = task({ project: "keep" });
  const db = getDb();
  addTaskLink(db, doomed, { system: "obsidian", relation: "note", externalId: "gone-note" });
  addTaskLink(db, kept, { system: "obsidian", relation: "note", externalId: "keep-note" });

  expect(deleteProject("gone")).toEqual({ deletedTasks: 1 });
  const remaining = getDb().query("SELECT task_id FROM task_links ORDER BY seq").all() as Array<{ task_id: string }>;
  expect(remaining).toEqual([{ task_id: kept }]);
});

test("forced markdown migration removes task links before deleting tasks", () => {
  const taskId = task();
  addTaskLink(getDb(), taskId, { system: "github", relation: "issue", externalId: "123" });

  expect(migrateFromMarkdown({ force: true })).toMatchObject({ tasks: 1, regressions: 0 });
  expect(getDb().query("SELECT COUNT(*) AS count FROM task_links").get()).toEqual({ count: 0 });
});

test("legacy github_issue, linear_id, and pr fields remain readable, writable, and projected", () => {
  const taskId = task({ github_issue: "GH-12", linear_id: "LIN-34", pr: "PR-56" });
  const loaded = loadTask(taskId);
  expect(loaded.data.github_issue).toBe("GH-12");
  expect(loaded.data.linear_id).toBe("LIN-34");
  expect(loaded.data.pr).toBe("PR-56");
  expect(listTaskLinks(getDb(), taskId)).toEqual([]);

  updateTask(
    taskId,
    { ...loaded.data, github_issue: "GH-13", linear_id: "LIN-35", pr: "PR-57" },
    loaded.body,
    "legacy-fields-test",
    {}
  );
  const updated = loadTask(taskId).data;
  expect({ github_issue: updated.github_issue, linear_id: updated.linear_id, pr: updated.pr }).toEqual({
    github_issue: "GH-13",
    linear_id: "LIN-35",
    pr: "PR-57",
  });

  const projection = fs.readFileSync(taskFilePath(taskId), "utf8");
  expect(projection).toContain("github_issue: GH-13");
  expect(projection).toContain("linear_id: LIN-35");
  expect(projection).toContain("pr: PR-57");
  expect(projection).not.toContain("task_links");
});
