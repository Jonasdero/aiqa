#!/usr/bin/env bun
// One-shot repair for a database where scripts/backfill-prefix-renumber.ts ran
// WITHOUT an alias layer: every old QA-#### id it renumbered is currently dead (no row's
// `id` or `legacy_id` matches it), and every outbox row it touched still points at the vanished
// old id in `aggregate_id` and/or embeds it in `idempotency_key`.
//
// Two independent, idempotent repairs, driven by the SAME oldId -> newId mapping the backfill
// script already wrote out, run in ONE transaction:
//   1. Stamp tasks.legacy_id = oldId on the row that now lives at newId, so
//      src/core/store.ts's resolveTaskId (loadTask/loadTaskWith/updateTask/taskExists/
//      requireTaskId) can find it by either id again.
//   2. Rewrite every outbox row's aggregate_id and idempotency_key that still embeds an old id, so
//      dedupe (idempotencyKey() in src/core/outbox.ts) matches under the new id again.
//
// Dry-run by default, refuses to write without --execute, backs up the sqlite file first via
// VACUUM INTO (one consistent file, unlike a live 3-file copy). Never run against the live
// ~/.aiqa/aiqa.sqlite directly -- point AIQA_HOME at a disposable copy.
//
// Durable by construction: when --execute sets an alias, this also rewrites that task's markdown
// projection with the new legacy_id, so a later `aiqa db migrate --force` (which rebuilds tasks
// FROM the projections) can never silently erase an alias this script just set.
//
// Usage:
//   bun scripts/repair-legacy-aliases.ts                 # dry run (default), no writes
//   bun scripts/repair-legacy-aliases.ts --execute        # apply, with a pre-write DB backup
//   bun scripts/repair-legacy-aliases.ts --mapping-path <path>
//   bun scripts/repair-legacy-aliases.ts --execute --force-realias  # allow overwriting an
//     existing, DIFFERENT legacy_id (refused by default -- see countAliasesToSet)

import fs from "node:fs";
import { getDb } from "../src/core/db";
import { withMutationLock } from "../src/core/lock";
import { dbPath, tasksDir, workspaceRoot } from "../src/core/paths";
import { loadTask, renderTaskMarkdown, reserveLegacyAlias } from "../src/core/store";
import { taskFilePath } from "../src/core/task";

type Db = ReturnType<typeof getDb>;

export type RepairResult = {
  aliasesSet: number;
  outboxAggregateIdsFixed: number;
  outboxIdempotencyKeysFixed: number;
  executed: boolean;
  backupPath: string | null;
  // Mapping entries whose newId has no matching task row -- distinct from the normal "already
  // applied" no-op (row.legacy_id === oldId). Surfaced instead of silently dropped (R5) so a
  // truncated/corrupt mapping file is distinguishable from legitimately-deleted tasks.
  missingTargets: Array<{ oldId: string; newId: string }>;
};

function loadMapping(mappingPath: string): Record<string, string> {
  if (!fs.existsSync(mappingPath)) {
    throw new Error(`No id mapping found at ${mappingPath}. Run scripts/backfill-prefix-renumber.ts first.`);
  }
  return JSON.parse(fs.readFileSync(mappingPath, "utf8")) as Record<string, string>;
}

// Rows already carrying the correct legacy_id are excluded here -- re-running is a no-op, same
// posture as backfill-prefix-renumber.ts. A mapping's newId with no matching row is reported
// separately (missingTargets, Fix B/R5) rather than silently skipped. A row whose legacy_id is
// already set to a DIFFERENT non-null value is a conflict (Fix D/R7): refuse unless forceRealias,
// matching this codebase's "explicit rejection, never silent" posture.
function countAliasesToSet(
  db: Db,
  mapping: Record<string, string>,
  opts: { forceRealias?: boolean } = {}
): { pending: Array<{ oldId: string; newId: string }>; missingTargets: Array<{ oldId: string; newId: string }> } {
  const pending: Array<{ oldId: string; newId: string }> = [];
  const missingTargets: Array<{ oldId: string; newId: string }> = [];
  for (const [oldId, newId] of Object.entries(mapping)) {
    const row = db.query("SELECT legacy_id FROM tasks WHERE id=?").get(newId) as { legacy_id: string | null } | null;
    if (!row) {
      missingTargets.push({ oldId, newId });
      continue;
    }
    if (row.legacy_id === oldId) continue;
    if (row.legacy_id !== null && !opts.forceRealias) {
      throw new Error(
        `Refusing to overwrite ${newId}'s existing legacy_id "${row.legacy_id}" with "${oldId}" -- pass forceRealias to allow this.`
      );
    }
    pending.push({ oldId, newId });
  }
  return { pending, missingTargets };
}

function setAliases(db: Db, pending: Array<{ oldId: string; newId: string }>): void {
  const update = db.query("UPDATE tasks SET legacy_id=$legacy_id WHERE id=$id");
  for (const { oldId, newId } of pending) {
    reserveLegacyAlias(db, newId, oldId); // rejects an alias that shadows or duplicates another task's id
    update.run({ $legacy_id: oldId, $id: newId });
  }
}

// `\b` on both sides mirrors backfill-prefix-renumber.ts's FREE_TEXT_ID: an id embedded in a
// longer token (e.g. "XQA-0055") must not match.
function idPattern(id: string): RegExp {
  return new RegExp(`\\b${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "g");
}

type OutboxRepairRow = { id: string; aggregate_type: string; aggregate_id: string; idempotency_key: string };

function planOutboxRepair(
  db: Db,
  mapping: Record<string, string>
): { aggregateIdFixes: Array<{ id: string; newAggregateId: string }>; keyFixes: Array<{ id: string; newKey: string }> } {
  const oldIds = Object.keys(mapping);
  const aggregateIdFixes: Array<{ id: string; newAggregateId: string }> = [];
  const keyFixes: Array<{ id: string; newKey: string }> = [];
  if (oldIds.length === 0) return { aggregateIdFixes, keyFixes };

  const rows = db.query("SELECT id, aggregate_type, aggregate_id, idempotency_key FROM outbox").all() as OutboxRepairRow[];
  for (const row of rows) {
    if (row.aggregate_type === "task" && mapping[row.aggregate_id]) {
      aggregateIdFixes.push({ id: row.id, newAggregateId: mapping[row.aggregate_id] });
    }
    // Rewrite EVERY old id mentioned anywhere in the key (not just the aggregate_id field) -- the
    // affected idempotency_key rows and aggregate_id rows can differ, so this scans the whole key text rather than assuming the id only ever
    // lives in the aggregate_id segment.
    let next = row.idempotency_key;
    let changed = false;
    for (const oldId of oldIds) {
      if (!next.includes(oldId)) continue;
      const replaced = next.replace(idPattern(oldId), mapping[oldId]);
      if (replaced !== next) {
        next = replaced;
        changed = true;
      }
    }
    if (changed) keyFixes.push({ id: row.id, newKey: next });
  }
  return { aggregateIdFixes, keyFixes };
}

function applyOutboxRepair(
  db: Db,
  plan: { aggregateIdFixes: Array<{ id: string; newAggregateId: string }>; keyFixes: Array<{ id: string; newKey: string }> }
): void {
  const updateAggregateId = db.query("UPDATE outbox SET aggregate_id=$aggregate_id WHERE id=$id");
  for (const fix of plan.aggregateIdFixes) updateAggregateId.run({ $aggregate_id: fix.newAggregateId, $id: fix.id });

  // Deliberately a plain UPDATE, no INSERT OR IGNORE / ON CONFLICT clause: idempotency_key is
  // UNIQUE, and a collision here (two rows landing on the same repaired key) means the outbox
  // already has a real duplicate that predates this repair -- the transaction aborting on that
  // UNIQUE violation is the correct outcome, not something to paper over.
  const updateKey = db.query("UPDATE outbox SET idempotency_key=$idempotency_key WHERE id=$id");
  for (const fix of plan.keyFixes) updateKey.run({ $idempotency_key: fix.newKey, $id: fix.id });
}

// VACUUM INTO writes one consistent, self-contained file from the live connection's current state
// (WAL included) in a single statement -- unlike copying the .sqlite/-wal/-shm files separately,
// which is not atomic against a live open connection.
function backupSqliteFile(db: Db): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${dbPath()}.bak-repair-aliases-${timestamp}`;
  db.query("VACUUM INTO ?").run(backupPath);
  return backupPath;
}

// Rewrites each just-aliased task's markdown projection so the alias is durable against a later
// `db migrate --force` (Fix A/B4). Post-commit, best-effort: a projection write failure here must
// never roll back or corrupt the DB result, same posture as store.ts's exportProjectionOrWarn.
function writeAliasProjections(pending: Array<{ oldId: string; newId: string }>): void {
  fs.mkdirSync(tasksDir(), { recursive: true });
  for (const { newId } of pending) {
    try {
      const { data, body } = loadTask(newId);
      fs.writeFileSync(taskFilePath(newId), renderTaskMarkdown(data, body));
    } catch (err) {
      console.warn(`Warning: could not write projection for ${newId}: ${(err as Error).message}`);
    }
  }
}

export function runRepair(opts: { execute: boolean; mappingPath?: string; forceRealias?: boolean }): RepairResult {
  const mappingPath = opts.mappingPath ?? `${workspaceRoot()}/backfill-id-mapping.json`;
  const mapping = loadMapping(mappingPath);
  const db = getDb();

  const { pending: pendingAliases, missingTargets } = countAliasesToSet(db, mapping, { forceRealias: opts.forceRealias });
  const outboxPlan = planOutboxRepair(db, mapping);

  if (!opts.execute) {
    return {
      aliasesSet: pendingAliases.length,
      outboxAggregateIdsFixed: outboxPlan.aggregateIdFixes.length,
      outboxIdempotencyKeysFixed: outboxPlan.keyFixes.length,
      executed: false,
      backupPath: null,
      missingTargets,
    };
  }

  if (pendingAliases.length === 0 && outboxPlan.aggregateIdFixes.length === 0 && outboxPlan.keyFixes.length === 0) {
    return { aliasesSet: 0, outboxAggregateIdsFixed: 0, outboxIdempotencyKeysFixed: 0, executed: true, backupPath: null, missingTargets };
  }

  const backupPath = withMutationLock(() => {
    const path = backupSqliteFile(db);
    db.transaction(() => {
      setAliases(db, pendingAliases);
      applyOutboxRepair(db, outboxPlan);
    })();
    writeAliasProjections(pendingAliases);
    return path;
  });

  return {
    aliasesSet: pendingAliases.length,
    outboxAggregateIdsFixed: outboxPlan.aggregateIdFixes.length,
    outboxIdempotencyKeysFixed: outboxPlan.keyFixes.length,
    executed: true,
    backupPath,
    missingTargets,
  };
}

function printReport(result: RepairResult): void {
  console.log(`Mode: ${result.executed ? "EXECUTE" : "DRY RUN"}`);
  console.log(`Aliases set (tasks.legacy_id): ${result.aliasesSet}`);
  console.log(`Outbox rows with aggregate_id fixed: ${result.outboxAggregateIdsFixed}`);
  console.log(`Outbox rows with idempotency_key fixed: ${result.outboxIdempotencyKeysFixed}`);
  console.log(`Mapping entries with no matching task row (missing targets): ${result.missingTargets.length}`);
  for (const { oldId, newId } of result.missingTargets) console.log(`  ${oldId} -> ${newId} (no such task)`);
  if (result.executed) {
    if (result.backupPath) console.log(`Backup written to: ${result.backupPath}`);
    else console.log("Nothing to do: already applied.");
  } else {
    console.log("Dry run only -- pass --execute to apply.");
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const forceRealias = args.includes("--force-realias");
  const mappingIdx = args.indexOf("--mapping-path");
  const mappingPath = mappingIdx !== -1 ? args[mappingIdx + 1] : undefined;
  printReport(runRepair({ execute, mappingPath, forceRealias }));
}
