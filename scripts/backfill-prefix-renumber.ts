#!/usr/bin/env bun
// One-shot backfill: renumbers EXISTING legacy QA-#### tickets into their project's --prefix
// (aiqa project set --prefix, migration 009) for projects that now have one. Additive-only
// migration counterpart -- new tasks already allocate under the prefix via
// src/core/store.ts's allocateTaskId; this script catches up tasks created BEFORE that prefix
// was set. Never run against the live ~/.aiqa/aiqa.sqlite directly -- point AIQA_HOME at a
// disposable copy (see test/scripts/backfill-prefix-renumber.test.ts for the pattern).
//
// Usage:
//   bun scripts/backfill-prefix-renumber.ts                 # dry run (default), no writes
//   bun scripts/backfill-prefix-renumber.ts --execute        # apply, with a pre-write DB backup
//   bun scripts/backfill-prefix-renumber.ts --execute --mapping-out <path>
//
// AIQA_HOME (same env var the CLI itself honors, see src/core/paths.ts) selects the workspace.

import fs from "node:fs";
import path from "node:path";
import { getDb, raiseIdCounterFloor } from "../src/core/db";
import { dbPath, tasksDir, workspaceRoot } from "../src/core/paths";
import { hasGitRepo, runGit } from "../src/core/git";

const LEGACY_ID_PATTERN = /^QA-\d{4,}$/;

// The measured blast radius: every column elsewhere in the schema that stores a task id and
// would go dangling if `tasks.id` were renamed underneath it without a matching update.
// depends_on_id/related_id were NOT in the prior hand-counted list this task's brief was written
// against -- both reference tasks.id exactly like their sibling task_id column, so they belong
// here too (see the "depends_on_id / related_id" finding in the final report).
const CHILD_REFS: Array<{ table: string; column: string }> = [
  { table: "tasks", column: "parent_id" },
  { table: "events", column: "task_id" },
  { table: "attempts", column: "task_id" },
  { table: "task_dependencies", column: "task_id" },
  { table: "task_dependencies", column: "depends_on_id" },
  { table: "regressions", column: "task_id" },
  { table: "verification_runs", column: "task_id" },
  { table: "task_related", column: "task_id" },
  { table: "task_related", column: "related_id" },
  { table: "reviews", column: "task_id" },
  { table: "papercuts", column: "aiqa_task_id" },
];

// Free-text columns that MAY contain a plain-text "QA-####" mention (e.g. "see QA-0055").
// These ARE rewritten, in the same transaction as the id columns, so no dead self-references
// survive the backfill. Substitution is anchored at word boundaries and driven by the same
// mapping; an id with no mapping entry (deleted task, foreign prefix family) is left byte-for-byte
// untouched and reported separately.
//
// `events.detail`, `verification_runs.output` and `attempts.summary` are deliberately EXCLUDED:
// `events` is an append-only audit ledger committed to git, and retroactively editing it makes the
// ledger describe something that never happened; the same reasoning applies to the other two
// historical-record columns. The alias layer (tasks.legacy_id, migration 010) makes rewriting
// their prose redundant anyway -- an old id mentioned in old prose still resolves.
const FREE_TEXT_COLUMNS: Array<{ table: string; column: string }> = [
  { table: "tasks", column: "body" },
  { table: "regressions", column: "body" },
  { table: "regressions", column: "title" },
];

export type BackfillPlan = {
  mapping: Record<string, string>; // oldId -> newId, only tasks actually being renumbered
  prefixStarts: Record<string, { start: number; count: number }>;
};

type Db = ReturnType<typeof getDb>;

// Builds the oldId -> newId mapping without writing anything: one legacy-QA-id task list per
// prefixed project, numbered from MAX(current id_counters.next_seq for that prefix, 1) so a
// prefix already in live use (post-feature tasks allocated before this backfill ever ran) is
// never handed a number a second time.
function buildPlan(db: Db): BackfillPlan {
  const projects = db
    .query("SELECT project, prefix FROM project_profiles WHERE prefix IS NOT NULL AND prefix <> ''")
    .all() as Array<{ project: string; prefix: string }>;

  const mapping: Record<string, string> = {};
  const prefixStarts: Record<string, { start: number; count: number }> = {};

  for (const { project, prefix } of projects) {
    const legacyTasks = (
      db.query("SELECT id, seq FROM tasks WHERE project = $project ORDER BY seq ASC").all({ $project: project }) as Array<{
        id: string;
        seq: number;
      }>
    ).filter((t) => LEGACY_ID_PATTERN.test(t.id));
    if (legacyTasks.length === 0) continue;

    const counterRow = db.query("SELECT next_seq FROM id_counters WHERE prefix=?").get(prefix) as
      | { next_seq: number }
      | null;
    const start = counterRow?.next_seq ?? 1;
    legacyTasks.forEach((t, i) => {
      mapping[t.id] = `${prefix}-${String(start + i).padStart(4, "0")}`;
    });
    prefixStarts[prefix] = { start, count: legacyTasks.length };
  }

  return { mapping, prefixStarts };
}

// TEMP tables live in SQLite's session-local temp database, never the persisted main file --
// safe to create/populate/count against even in dry-run mode.
function withIdMapTable<T>(db: Db, mapping: Record<string, string>, fn: () => T): T {
  db.exec("CREATE TEMP TABLE _id_map (old_id TEXT PRIMARY KEY, new_id TEXT NOT NULL)");
  const insert = db.query("INSERT INTO _id_map (old_id, new_id) VALUES ($old, $new)");
  for (const [oldId, newId] of Object.entries(mapping)) insert.run({ $old: oldId, $new: newId });
  try {
    return fn();
  } finally {
    db.exec("DROP TABLE _id_map");
  }
}

function countAffected(db: Db): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { table, column } of CHILD_REFS) {
    const row = db
      .query(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} IN (SELECT old_id FROM _id_map)`)
      .get() as { c: number };
    counts[`${table}.${column}`] = row.c;
  }
  const idRow = db.query("SELECT COUNT(*) AS c FROM tasks WHERE id IN (SELECT old_id FROM _id_map)").get() as {
    c: number;
  };
  counts["tasks.id"] = idRow.c;
  return counts;
}

function countFreeTextMentions(db: Db): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { table, column } of FREE_TEXT_COLUMNS) {
    const row = db.query(`SELECT COUNT(*) AS c FROM ${table} WHERE ${column} LIKE '%QA-%'`).get() as { c: number };
    counts[`${table}.${column}`] = row.c;
  }
  return counts;
}

// `\b` on both sides: "XQA-0055" and "QA-00551x" must not match, while a bare id inside prose or
// inside a JSON string value must. \d{4,} mirrors TASK_ID_PATTERN.
const FREE_TEXT_ID = /\bQA-\d{4,}\b/g;

export type FreeTextStats = { replaced: Record<string, number>; unmapped: Record<string, number> };

// One pass over the free-text columns. `write: false` counts without touching anything, so the dry
// run reports exactly what --execute would change.
function rewriteFreeText(db: Db, mapping: Record<string, string>, write: boolean): FreeTextStats {
  const replaced: Record<string, number> = {};
  const unmapped: Record<string, number> = {};

  for (const { table, column } of FREE_TEXT_COLUMNS) {
    const key = `${table}.${column}`;
    replaced[key] = 0;
    unmapped[key] = 0;

    const rows = db
      .query(`SELECT rowid AS rid, ${column} AS val FROM ${table} WHERE ${column} LIKE '%QA-%'`)
      .all() as Array<{ rid: number; val: string | null }>;

    const update = db.query(`UPDATE ${table} SET ${column} = $val WHERE rowid = $rid`);

    for (const row of rows) {
      if (typeof row.val !== "string") continue;
      let hits = 0;
      const next = row.val.replace(FREE_TEXT_ID, (match) => {
        const mapped = mapping[match];
        if (mapped === undefined) {
          unmapped[key] += 1;
          return match;
        }
        hits += 1;
        return mapped;
      });
      replaced[key] += hits;
      if (write && hits > 0) update.run({ $val: next, $rid: row.rid });
    }
  }

  return { replaced, unmapped };
}

function applyDbRewrite(db: Db, plan: BackfillPlan): void {
  db.transaction(() => {
    // Transaction-scoped only (resets at COMMIT/ROLLBACK). Lets child-table rows point at a new
    // tasks.id before that row is renamed (and vice versa) without tripping SQLite's per-statement
    // FK check -- both this DB's FKs (plain REFERENCES, no ON UPDATE CASCADE) require this, since
    // `PRAGMA foreign_keys` itself is a documented no-op inside a transaction.
    db.exec("PRAGMA defer_foreign_keys = ON;");
    for (const { table, column } of CHILD_REFS) {
      db.exec(
        `UPDATE ${table} SET ${column} = (SELECT new_id FROM _id_map WHERE old_id = ${table}.${column}) ` +
          `WHERE ${column} IN (SELECT old_id FROM _id_map)`
      );
    }
    db.exec(
      "UPDATE tasks SET id = (SELECT new_id FROM _id_map WHERE old_id = tasks.id) WHERE id IN (SELECT old_id FROM _id_map)"
    );
    // Same transaction as the id columns: an aborted run must not leave prose pointing at new ids
    // while the id columns still hold the old ones.
    rewriteFreeText(db, plan.mapping, true);
    for (const [prefix, { start, count }] of Object.entries(plan.prefixStarts)) {
      raiseIdCounterFloor(db, prefix, start + count - 1);
    }
    const violations = db.query("PRAGMA foreign_key_check").all();
    if (violations.length > 0) {
      throw new Error(`Backfill would leave ${violations.length} dangling foreign key reference(s); rolled back.`);
    }
  })();
}

function backupSqliteFile(): string {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupPath = `${dbPath()}.bak-backfill-${timestamp}`;
  fs.copyFileSync(dbPath(), backupPath);
  for (const ext of ["-wal", "-shm"]) {
    const side = `${dbPath()}${ext}`;
    if (fs.existsSync(side)) fs.copyFileSync(side, `${backupPath}${ext}`);
  }
  return backupPath;
}

// Renames a renumbered task's markdown projection and rewrites its own self-referential `id:`
// (and, when it points at another renumbered task, `parent_id:`) frontmatter fields -- see
// src/core/store.ts's renderTaskMarkdown for the field names. Uses git mv (workspaceRoot() --
// the ~/.aiqa DATA repo, NOT this aiqa CLI source repo, see src/core/git.ts) when that workspace
// is a git repo, so history follows the rename; falls back to a plain fs rename otherwise.
function renameMarkdownProjection(oldId: string, newId: string, mapping: Record<string, string>): void {
  const oldPath = path.join(tasksDir(), `${oldId}.md`);
  const newPath = path.join(tasksDir(), `${newId}.md`);
  if (!fs.existsSync(oldPath)) return; // projection can legitimately be missing/regenerable

  let content = fs.readFileSync(oldPath, "utf8");
  content = content.replace(/^id: .*$/m, `id: ${newId}`);
  content = content.replace(/^parent_id: (.*)$/m, (line, value: string) => {
    const mapped = mapping[value.trim()];
    return mapped ? `parent_id: ${mapped}` : line;
  });
  fs.writeFileSync(oldPath, content);

  if (hasGitRepo()) {
    runGit(["mv", path.relative(workspaceRoot(), oldPath), path.relative(workspaceRoot(), newPath)]);
  } else {
    fs.renameSync(oldPath, newPath);
  }
}

export type BackfillResult = {
  mapping: Record<string, string>;
  affected: Record<string, number>;
  freeText: Record<string, number>;
  freeTextRewrite: FreeTextStats;
  executed: boolean;
  backupPath: string | null;
  mappingOutPath: string | null;
};

export function runBackfill(opts: { execute: boolean; mappingOutPath?: string }): BackfillResult {
  const db = getDb();
  const plan = buildPlan(db);

  return withIdMapTable(db, plan.mapping, (): BackfillResult => {
    const affected = countAffected(db);
    const freeText = countFreeTextMentions(db);
    const freeTextRewrite = rewriteFreeText(db, plan.mapping, false);

    if (!opts.execute || Object.keys(plan.mapping).length === 0) {
      return {
        mapping: plan.mapping,
        affected,
        freeText,
        freeTextRewrite,
        executed: false,
        backupPath: null,
        mappingOutPath: null,
      };
    }

    const backupPath = backupSqliteFile();
    applyDbRewrite(db, plan);
    for (const [oldId, newId] of Object.entries(plan.mapping)) {
      renameMarkdownProjection(oldId, newId, plan.mapping);
    }

    const mappingOutPath = opts.mappingOutPath ?? path.join(workspaceRoot(), "backfill-id-mapping.json");
    fs.writeFileSync(mappingOutPath, JSON.stringify(plan.mapping, null, 2));

    return { mapping: plan.mapping, affected, freeText, freeTextRewrite, executed: true, backupPath, mappingOutPath };
  });
}

function printReport(result: BackfillResult): void {
  const renumberedCount = Object.keys(result.mapping).length;
  console.log(`Mode: ${result.executed ? "EXECUTE" : "DRY RUN"}`);
  console.log(`Tasks to renumber: ${renumberedCount}`);
  console.log("Per-table affected row counts:");
  for (const [key, count] of Object.entries(result.affected)) console.log(`  ${key}: ${count}`);
  console.log("Rows containing a 'QA-' mention:");
  for (const [key, count] of Object.entries(result.freeText)) console.log(`  ${key}: ${count}`);
  console.log("Free-text ids rewritten / left unmapped:");
  for (const key of Object.keys(result.freeTextRewrite.replaced)) {
    console.log(`  ${key}: ${result.freeTextRewrite.replaced[key]} rewritten, ${result.freeTextRewrite.unmapped[key]} unmapped`);
  }
  const totalUnmapped = Object.values(result.freeTextRewrite.unmapped).reduce((a, b) => a + b, 0);
  if (totalUnmapped > 0) {
    console.log(`  NOTE: ${totalUnmapped} free-text id(s) have no mapping entry and are left untouched.`);
  }
  if (result.executed) {
    console.log(`Backup written to: ${result.backupPath}`);
    console.log(`Mapping written to: ${result.mappingOutPath}`);
  } else if (renumberedCount === 0) {
    console.log("Nothing to do: no project has both a --prefix set and legacy QA-#### tasks.");
  } else {
    console.log("Dry run only -- pass --execute to apply.");
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const execute = args.includes("--execute");
  const mappingOutIdx = args.indexOf("--mapping-out");
  const mappingOutPath = mappingOutIdx !== -1 ? args[mappingOutIdx + 1] : undefined;
  printReport(runBackfill({ execute, mappingOutPath }));
}
