import type { Database } from "bun:sqlite";
import type { RequestContext } from "./context";
import { allocateWithRetry, insertEvent, requireCurrentTaskZone } from "./store";
import { nowIso } from "./task";
import { redactJsonText, redactString } from "./redact";

export const TASK_LINK_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_TASK_LINK_EXTERNAL_ID_LENGTH = 512;
export const MAX_TASK_LINK_URL_LENGTH = 2048;
export const MAX_TASK_LINK_METADATA_LENGTH = 8192;

export interface TaskLink {
  id: string;
  taskId: string;
  system: string;
  relation: string;
  externalId: string;
  url: string | null;
  metadata: string;
  createdAt: string;
}

export interface TaskLinkIdentity {
  system: string;
  relation: string;
  externalId: string;
}

export interface AddTaskLinkInput extends TaskLinkIdentity {
  url?: string;
  metadata?: string;
}

type TaskLinkRow = {
  id: string;
  task_id: string;
  system: string;
  relation: string;
  external_id: string;
  url: string | null;
  metadata: string;
  created_at: string;
};

export class DuplicateTaskLinkError extends Error {
  constructor(taskId: string, identity: TaskLinkIdentity) {
    super(`Task link already exists: ${taskId} ${identity.system}/${identity.relation}/${identity.externalId}`);
  }
}

function rowToTaskLink(row: TaskLinkRow): TaskLink {
  return {
    id: row.id,
    taskId: row.task_id,
    system: row.system,
    relation: row.relation,
    externalId: row.external_id,
    url: row.url,
    metadata: row.metadata,
    createdAt: row.created_at,
  };
}

function assertSlug(name: "system" | "relation", value: string): void {
  if (!TASK_LINK_SLUG_PATTERN.test(value)) {
    throw new Error(`${name} must be a slug matching /^[a-z0-9]+(-[a-z0-9]+)*$/`);
  }
}

function assertMaxLength(field: string, value: string, maxLength: number): void {
  if (value.length > maxLength) throw new Error(`${field} exceeds the ${maxLength} character limit`);
}

function validateIdentity(identity: TaskLinkIdentity): void {
  assertSlug("system", identity.system);
  assertSlug("relation", identity.relation);
  assertMaxLength("external_id", identity.externalId, MAX_TASK_LINK_EXTERNAL_ID_LENGTH);
  if (identity.externalId.trim().length === 0) throw new Error("externalId must not be empty");
}

function validateMetadata(metadata: string): void {
  assertMaxLength("metadata", metadata, MAX_TASK_LINK_METADATA_LENGTH);
  try {
    JSON.parse(metadata);
  } catch {
    throw new Error("metadata must be valid JSON");
  }
}

function assertTaskExists(db: Database, taskId: string): void {
  if (!db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId)) throw new Error(`Task not found: ${taskId}`);
}

function eventDetail(taskId: string, identity: TaskLinkIdentity): Record<string, string> {
  return {
    task_id: taskId,
    system: identity.system,
    relation: identity.relation,
    external_id: identity.externalId,
  };
}

export function addTaskLink(
  db: Database,
  taskId: string,
  input: AddTaskLinkInput,
  ctx?: RequestContext
): TaskLink {
  const identity: TaskLinkIdentity = { ...input };
  validateIdentity(identity);
  const metadata = redactJsonText(input.metadata ?? "{}");
  validateMetadata(metadata);
  const url = input.url === undefined ? undefined : redactString(input.url);
  if (url !== undefined) assertMaxLength("url", url, MAX_TASK_LINK_URL_LENGTH);
  assertTaskExists(db, taskId);

  try {
    return allocateWithRetry(db, (): TaskLink => {
      requireCurrentTaskZone(db, taskId, ctx);
      const { maxSeq } = db.query("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM task_links").get() as { maxSeq: number };
      const seq = maxSeq + 1;
      const id = `LINK-${String(seq).padStart(4, "0")}`;
      const createdAt = nowIso();
      db.query(
        `INSERT INTO task_links (id, seq, task_id, system, relation, external_id, url, metadata, created_at)
         VALUES ($id, $seq, $task_id, $system, $relation, $external_id, $url, $metadata, $created_at)`
      ).run({
        $id: id,
        $seq: seq,
        $task_id: taskId,
        $system: input.system,
        $relation: input.relation,
        $external_id: identity.externalId,
        $url: url ?? null,
        $metadata: metadata,
        $created_at: createdAt,
      });
      insertEvent(db, "link.add", taskId, eventDetail(taskId, identity), ctx);
      return {
        id,
        taskId,
        system: input.system,
        relation: input.relation,
        externalId: identity.externalId,
        url: url ?? null,
        metadata,
        createdAt,
      };
    });
  } catch (error) {
    const duplicate = db
      .query("SELECT 1 FROM task_links WHERE task_id=? AND system=? AND relation=? AND external_id=?")
      .get(taskId, identity.system, identity.relation, identity.externalId);
    if (duplicate) throw new DuplicateTaskLinkError(taskId, identity);
    throw error;
  }
}

export function listTaskLinks(db: Database, taskId: string): TaskLink[] {
  assertTaskExists(db, taskId);
  return (db.query("SELECT * FROM task_links WHERE task_id=? ORDER BY seq").all(taskId) as TaskLinkRow[]).map(rowToTaskLink);
}

export function removeTaskLink(
  db: Database,
  taskId: string,
  identity: TaskLinkIdentity,
  ctx?: RequestContext
): TaskLink {
  validateIdentity(identity);
  assertTaskExists(db, taskId);
  const tx = db.transaction(() => {
    requireCurrentTaskZone(db, taskId, ctx);
    const row = db
      .query("SELECT * FROM task_links WHERE task_id=? AND system=? AND relation=? AND external_id=?")
      .get(taskId, identity.system, identity.relation, identity.externalId) as TaskLinkRow | null;
    if (!row) throw new Error(`Task link not found: ${taskId} ${identity.system}/${identity.relation}/${identity.externalId}`);
    db.query("DELETE FROM task_links WHERE id=?").run(row.id);
    insertEvent(db, "link.remove", taskId, eventDetail(taskId, identity), ctx);
    return rowToTaskLink(row);
  });
  return tx.immediate();
}
