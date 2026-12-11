import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { addTaskLink } from "../../src/core/task-links";
import {
  DuplicateOutboxError,
  enqueueOutbox,
  listOutbox,
  NOOP_OUTBOX_ADAPTER,
  OutboxInFlightError,
  publishOutbox,
  pruneOutbox,
  retryOutbox,
  type OutboxEventType,
  type OutboxAdapter,
} from "../../src/core/outbox";
import { claimTask, createTask, deleteTask, updateTask } from "../../src/core/store";
import { localHumanContext } from "../../src/core/context";
import { DEFAULT_PRIORITY, nowIso, type TaskData } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-outbox-"));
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
  return createTask(fields(overrides), "# Task\n", {
    type: "bug",
    token: "raw-token",
    lease_token: "aiqa_lease_secret",
    findings: "review prose",
    url: "https://link.test/private",
  });
}

function insertDueOutbox(idempotencyKey: string, eventType: OutboxEventType = "task.created", aggregateId = "QA-9999") {
  return enqueueOutbox(getDb(), {
    eventType,
    aggregateType: "task",
    aggregateId,
    discriminator: idempotencyKey,
    payload: { task_id: aggregateId, state: "backlog" },
  });
}

test("domain mutation and outbox row roll back together", () => {
  const db = getDb();
  expect(() => {
    const tx = db.transaction(() => {
      db.query(
        `INSERT INTO tasks
          (id,seq,type,project,status,risk,priority,repo,branch,"commit",pr,linear_id,github_issue,regression_required,created_at,updated_at,body,parent_id,role,zone)
         VALUES ('QA-ROLLBACK',999,'bug','p','backlog','medium',100,'','','','','','','false',datetime('now'),datetime('now'),'# rollback',NULL,'task','local')`
      ).run();
      enqueueOutbox(db, {
        eventType: "task.created",
        aggregateType: "task",
        aggregateId: "QA-ROLLBACK",
        discriminator: "created",
        payload: { task_id: "QA-ROLLBACK", state: "backlog" },
      });
      throw new Error("force rollback after enqueue");
    });
    tx.immediate();
  }).toThrow("force rollback after enqueue");
  expect(db.query("SELECT 1 FROM tasks WHERE id='QA-ROLLBACK'").get()).toBeNull();
  expect(db.query("SELECT 1 FROM outbox WHERE aggregate_id='QA-ROLLBACK'").get()).toBeNull();
});

test("duplicate logical enqueue surfaces a typed error and leaves one row", () => {
  const first = insertDueOutbox("created");
  expect(() => insertDueOutbox("created")).toThrow(DuplicateOutboxError);
  expect(listOutbox(getDb())).toHaveLength(1);
  expect(getDb().query("SELECT id FROM outbox WHERE id=?").get(first.id)).toEqual({ id: first.id });
});

test("task claim occurrences with the same deadline get distinct outbox rows", () => {
  const taskId = task();
  const deadline = "2026-08-01T01:00:00.000Z";
  expect(claimTask(taskId, "same-session", deadline, "2026-08-01T00:00:00.000Z", localHumanContext())).toBe(true);
  getDb().query("UPDATE tasks SET claimed_by=NULL, claimed_until=NULL WHERE id=?").run(taskId);
  expect(claimTask(taskId, "same-session", deadline, "2026-08-01T00:00:01.000Z", localHumanContext())).toBe(true);
  const rows = getDb().query("SELECT id, idempotency_key FROM outbox WHERE event_type='task.claimed' AND aggregate_id=? ORDER BY seq").all(taskId) as {
    id: string; idempotency_key: string;
  }[];
  expect(rows).toHaveLength(2);
  expect(rows[0]?.idempotency_key).not.toBe(rows[1]?.idempotency_key);
});

test("publisher marks a claimed row published on adapter success and does not republish it", async () => {
  const row = insertDueOutbox("success");
  const published: string[] = [];
  const adapter: OutboxAdapter = { publish: (event) => { published.push(event.id); } };
  expect((await publishOutbox(getDb(), adapter, { limit: 10 })).published).toBe(1);
  expect(published).toEqual([row.id]);
  expect((await publishOutbox(getDb(), adapter, { limit: 10 })).published).toBe(0);
  expect(listOutbox(getDb(), { pending: true })).toEqual([]);
});

test("publisher failure increments attempts, truncates the error, and applies growing backoff", async () => {
  const row = insertDueOutbox("failure");
  const error = "provider failure ".repeat(200);
  const adapter: OutboxAdapter = { publish: () => { throw new Error(error); } };
  const first = await publishOutbox(getDb(), adapter, { limit: 10 });
  expect(first.failed).toBe(1);
  const afterFirst = getDb().query("SELECT attempts,last_error,available_at FROM outbox WHERE id=?").get(row.id) as {
    attempts: number; last_error: string; available_at: string;
  };
  expect(afterFirst.attempts).toBe(1);
  expect(afterFirst.last_error).toHaveLength(1000);
  expect(afterFirst.available_at > nowIso()).toBe(true);

  retryOutbox(getDb(), row.id);
  await publishOutbox(getDb(), adapter, { limit: 10 });
  const afterSecond = getDb().query("SELECT attempts,available_at FROM outbox WHERE id=?").get(row.id) as {
    attempts: number; available_at: string;
  };
  expect(afterSecond.attempts).toBe(2);
  expect(Date.parse(afterSecond.available_at)).toBeGreaterThan(Date.parse(afterFirst.available_at));
});

test("future rows are not claimed and retry makes a failed row due", async () => {
  const row = insertDueOutbox("future");
  getDb().query("UPDATE outbox SET available_at=? WHERE id=?").run(new Date(Date.now() + 60_000).toISOString(), row.id);
  expect((await publishOutbox(getDb(), NOOP_OUTBOX_ADAPTER)).claimed).toBe(0);
  expect(() => retryOutbox(getDb(), row.id)).toThrow(OutboxInFlightError);
});

test("retry reclaims stale and failed rows but refuses a live claim", () => {
  const stale = insertDueOutbox("stale");
  getDb().query("UPDATE outbox SET available_at=? WHERE id=?").run("2026-07-31T00:00:00.000Z", stale.id);
  expect(retryOutbox(getDb(), stale.id, "2026-08-01T00:00:00.000Z").availableAt).toBe("2026-08-01T00:00:00.000Z");

  const failed = insertDueOutbox("failed");
  getDb().query("UPDATE outbox SET available_at=?, last_error=? WHERE id=?").run("2026-08-02T00:00:00.000Z", "failed", failed.id);
  expect(retryOutbox(getDb(), failed.id, "2026-08-01T00:00:00.000Z").availableAt).toBe("2026-08-01T00:00:00.000Z");

  const live = insertDueOutbox("live");
  getDb().query("UPDATE outbox SET available_at=? WHERE id=?").run("2026-08-02T00:00:00.000Z", live.id);
  expect(() => retryOutbox(getDb(), live.id, "2026-08-01T00:00:00.000Z")).toThrow(OutboxInFlightError);
});

test("prune removes only published rows older than the retention window", () => {
  const oldPublished = insertDueOutbox("old-published");
  const recentPublished = insertDueOutbox("recent-published");
  const unpublished = insertDueOutbox("old-unpublished");
  getDb().query("UPDATE outbox SET published_at=? WHERE id=?").run("2026-06-01T00:00:00.000Z", oldPublished.id);
  getDb().query("UPDATE outbox SET published_at=? WHERE id=?").run("2026-07-20T00:00:00.000Z", recentPublished.id);
  getDb().query("UPDATE outbox SET available_at=? WHERE id=?").run("2026-06-01T00:00:00.000Z", unpublished.id);
  expect(pruneOutbox(getDb(), { now: "2026-08-01T00:00:00.000Z" })).toBe(1);
  expect(getDb().query("SELECT id FROM outbox WHERE id=?").get(oldPublished.id)).toBeNull();
  expect(getDb().query("SELECT id FROM outbox WHERE id=?").get(recentPublished.id)).toEqual({ id: recentPublished.id });
  expect(getDb().query("SELECT id FROM outbox WHERE id=?").get(unpublished.id)).toEqual({ id: unpublished.id });
  expect(pruneOutbox(getDb(), { now: "2026-08-01T00:00:00.000Z" })).toBe(0);
});

test("outbox deletion is independent from aggregate deletion", () => {
  const taskId = task();
  const row = insertDueOutbox("delete-survives", "task.completed", taskId);
  deleteTask(taskId);
  expect(getDb().query("SELECT aggregate_id FROM outbox WHERE id=?").get(row.id)).toEqual({ aggregate_id: taskId });
});

test("wired event payloads contain metadata only", () => {
  const taskId = task({ status: "backlog" });
  addTaskLink(getDb(), taskId, {
    system: "github",
    relation: "issue",
    externalId: "42",
    url: "https://link.test/private?token=link-secret",
    metadata: '{"findings":"link metadata secret"}',
  });
  const loaded = getDb().query("SELECT * FROM tasks WHERE id=?").get(taskId) as { version: number };
  const current = fields({ status: "ready_for_ai" });
  updateTask(taskId, { ...current, id: taskId, version: loaded.version }, "# contains raw-token findings https://link.test/private\n", "move", { to: "ready_for_ai" });
  const dump = JSON.stringify(getDb().query("SELECT * FROM outbox ORDER BY seq").all());
  expect(dump).not.toContain("raw-token");
  expect(dump).not.toContain("review prose");
  expect(dump).not.toContain("https://link.test/private");
});
