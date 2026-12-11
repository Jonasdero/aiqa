import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { workspaceRoot } from "../../src/core/paths";
import { taskFilePath } from "../../src/core/task";
import { createTask, loadTask, upsertProjectProfile } from "../../src/core/store";
import { enqueueOutbox, DuplicateOutboxError } from "../../src/core/outbox";
import { runRepair } from "../../scripts/repair-legacy-aliases";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-repair-aliases-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// "tail" carries its own --prefix so the seeded task's real id (TAIL-0001) is never confused with
// the QA-#### legacy id under test -- a bare project would default to the same "QA" prefix and the
// mapping's "QA-0001" could collide with the task's own freshly-allocated id.
function seedTask() {
  upsertProjectProfile("tail", { prefix: "TAIL" });
  return createTask(
    {
      type: "bug", project: "tail", status: "backlog", risk: "low", priority: 100,
      repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
      regression_required: "false", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
    "body",
    {}
  );
}

function writeMapping(mapping: Record<string, string>): string {
  const mappingPath = path.join(workspaceRoot(), "backfill-id-mapping.json");
  fs.writeFileSync(mappingPath, JSON.stringify(mapping, null, 2));
  return mappingPath;
}

test("dry run stamps zero legacy_id aliases and rewrites zero outbox rows", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });

  const db = getDb();
  enqueueOutbox(db, {
    eventType: "task.created", aggregateType: "task", aggregateId: "QA-0001", discriminator: "created",
    payload: { task_id: "QA-0001" },
  });
  db.close();

  const result = runRepair({ execute: false });
  expect(result.executed).toBe(false);
  expect(result.aliasesSet).toBe(1);
  expect(result.outboxAggregateIdsFixed).toBe(1);

  expect(() => loadTask("QA-0001")).toThrow(/Task not found/);
});

test("execute sets the legacy_id alias so the old id resolves again", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });

  runRepair({ execute: true });

  expect(loadTask("QA-0001").data.id).toBe(newId);
});

test("execute refuses an alias that equals another task's canonical id and sets nothing", () => {
  const newId = seedTask();
  const bare = createTask(
    {
      type: "bug", project: "bare", status: "backlog", risk: "low", priority: 100,
      repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
      regression_required: "false", created_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    },
    "body",
    {}
  );
  writeMapping({ [bare]: newId }); // the mapped old id is live again as someone else's canonical id

  expect(() => runRepair({ execute: true })).toThrow(/collides/);
  expect((getDb().query("SELECT legacy_id FROM tasks WHERE id=?").get(newId) as { legacy_id: string | null }).legacy_id).toBeNull();
});

test("execute repairs an outbox row's aggregate_id and idempotency_key so dedupe works under the new id", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });

  const db = getDb();
  const record = enqueueOutbox(db, {
    eventType: "task.blocked", aggregateType: "task", aggregateId: "QA-0001", discriminator: "version-1",
    payload: { task_id: "QA-0001" },
  });
  db.close();

  runRepair({ execute: true });

  const db2 = getDb();
  const row = db2.query("SELECT aggregate_id, idempotency_key FROM outbox WHERE id=?").get(record.id) as
    { aggregate_id: string; idempotency_key: string } | null;
  db2.close();
  expect(row?.aggregate_id).toBe(newId);
  expect(row?.idempotency_key).toBe(`task.blocked:task:${newId}:version-1`);
  // Dedupe lookup performed under the NEW id must find the repaired row: enqueueOutbox computes
  // the exact same key from (eventType, aggregateType, aggregateId, discriminator) and throws
  // DuplicateOutboxError only when a row with that key already exists.
  const db3 = getDb();
  let threw: unknown;
  try {
    enqueueOutbox(db3, {
      eventType: "task.blocked", aggregateType: "task", aggregateId: newId, discriminator: "version-1",
      payload: { task_id: newId },
    });
  } catch (err) {
    threw = err;
  } finally {
    db3.close();
  }
  expect(threw).toBeInstanceOf(DuplicateOutboxError);
});

test("re-running is a no-op (idempotent)", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });
  runRepair({ execute: true });
  const second = runRepair({ execute: true });
  expect(second.aliasesSet).toBe(0);
  expect(second.outboxAggregateIdsFixed).toBe(0);
  expect(second.outboxIdempotencyKeysFixed).toBe(0);
});

// Fix A (B4): the repair must be durable against a subsequent `db migrate --force`, which rebuilds
// tasks FROM the markdown projections. That's only true if the alias also lands in the projection.
test("execute writes the alias into the task's markdown projection, not just the DB", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });

  runRepair({ execute: true });

  const projection = fs.readFileSync(taskFilePath(newId), "utf8");
  expect(projection).toMatch(/^legacy_id: QA-0001$/m);
});

// Fix B (R5): a mapping entry whose newId has no matching task row must be surfaced, not silently
// dropped -- otherwise there's no way to tell "legitimately deleted" from "corrupt mapping file".
test("dry run surfaces mapping entries whose newId has no matching task row", () => {
  writeMapping({ "QA-0001": "TAIL-9999" });

  const result = runRepair({ execute: false });

  expect(result.aliasesSet).toBe(0);
  expect(result.missingTargets).toEqual([{ oldId: "QA-0001", newId: "TAIL-9999" }]);
});

// Fix C (R6): backupSqliteFile must produce one consistent, restorable file via VACUUM INTO instead
// of three racy copyFileSync calls against a live connection.
test("execute produces a valid, restorable sqlite backup", () => {
  const newId = seedTask();
  writeMapping({ "QA-0001": newId });

  const result = runRepair({ execute: true });

  expect(result.backupPath).not.toBeNull();
  expect(fs.existsSync(result.backupPath as string)).toBe(true);
  expect(fs.statSync(result.backupPath as string).size).toBeGreaterThan(0);
  const backupDb = new Database(result.backupPath as string, { readonly: true });
  const check = backupDb.query("PRAGMA integrity_check").get() as { integrity_check: string };
  backupDb.close();
  expect(check.integrity_check).toBe("ok");
});

// Fix D (R7): a legacy_id already set to a DIFFERENT value from a prior run/mapping must never be
// silently clobbered -- refuse by default, only overwrite when the caller explicitly opts in.
test("refuses to overwrite a legacy_id already set to a different value, unless forceRealias", () => {
  const newId = seedTask();
  const db = getDb();
  db.query("UPDATE tasks SET legacy_id=$legacy_id WHERE id=$id").run({ $legacy_id: "QA-OLD", $id: newId });
  db.close();
  writeMapping({ "QA-0001": newId });

  expect(() => runRepair({ execute: true })).toThrow();

  const db2 = getDb();
  const row = db2.query("SELECT legacy_id FROM tasks WHERE id=?").get(newId) as { legacy_id: string | null };
  db2.close();
  expect(row.legacy_id).toBe("QA-OLD");

  const result = runRepair({ execute: true, forceRealias: true });
  expect(result.aliasesSet).toBe(1);
  const db3 = getDb();
  const row2 = db3.query("SELECT legacy_id FROM tasks WHERE id=?").get(newId) as { legacy_id: string | null };
  db3.close();
  expect(row2.legacy_id).toBe("QA-0001");
});
