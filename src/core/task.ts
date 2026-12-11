import fs from "node:fs";
import path from "node:path";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter";
import { tasksDir } from "./paths";
import { isValidStatus } from "./status";
import { isValidTaskKind, TASK_KINDS, type TaskKind } from "./workflow";

// Phase 10: the task-kind vocabulary now lives in exactly ONE place, src/core/workflow.ts's
// KIND_WORKFLOW table (TASK_KINDS is derived from its keys). `TaskType` stays as a plain ALIAS of
// TaskKind rather than being deleted: roughly ten modules already import `TaskType` from here, and
// renaming the type across all of them would be pure churn with no behavior change. Re-exporting
// TASK_KINDS/isValidTaskKind alongside it means a caller that already imports from "./task" for
// TaskType/RISK_LEVELS doesn't need a second import from "./workflow" just to validate a kind.
export type TaskType = TaskKind;
export { TASK_KINDS, isValidTaskKind, type TaskKind };

export const DEFAULT_PRIORITY = 100;

export type TaskData = {
  id: string;
  type: TaskType;
  project: string;
  status: string;
  risk: string;
  priority: number;
  repo: string;
  branch: string;
  commit: string;
  pr: string;
  linear_id: string;
  github_issue: string;
  regression_required: string;
  created_at: string;
  updated_at: string;
  // Optional (rather than required) so the many existing TaskData object literals across
  // store.ts/commands/tests (out of scope here — see QA-0018) keep type-checking unchanged;
  // coerceTaskData is the one place that normalizes these to concrete values on every read.
  parent_id?: string | null;
  role?: "task" | "epic";
  // The alias a per-project prefix rename (migration 009's backfill-prefix-renumber.ts) left behind
  // on a renumbered task -- its old QA-#### id, so store.ts's resolveTaskId can still find the row
  // by either id. Optional for the same reason as parent_id/role above: only a row that was
  // actually renumbered carries one; every other TaskData literal (including every existing test
  // fixture) omits it and keeps meaning "no alias", identical to today's behavior.
  legacy_id?: string | null;
  // Phase 4 optimistic-concurrency token (docs/architecture/agent-work-ledger-plan.md Section 9).
  // Optional for the same reason as parent_id/role above: any TaskData sourced from loadTask()/a
  // DB row (via rowToTask) always carries a defined version; only synthetic/hand-built object
  // literals (mostly in tests) omit it, and updateTask() treats an undefined version as
  // fail-open (unconditional update, no CAS check possible) rather than a validation error.
  // Note: buildTaskTemplate/writeTask below serialize TaskData via serializeFrontmatter(data as
  // unknown as Record<string,string>), which would leak `version` into markdown IF either were
  // ever wired into a live write path -- today they aren't (renderTaskMarkdown in store.ts is the
  // one used projection path, and it builds an explicit field-by-field record with no `version`
  // key, so version deliberately never reaches markdown). Any future live use of writeTask/
  // buildTaskTemplate would need the same explicit-field treatment.
  version?: number;
};

export function nowIso(): string {
  return new Date().toISOString();
}

export function taskFilePath(id: string): string {
  return path.join(tasksDir(), `${id}.md`);
}

// Shared by src/core/git.ts, src/server/api.ts, and src/core/store.ts's markdown migration — the
// one place that defines what a well-formed task id looks like, so a hand-edited projection can't
// smuggle a traversal/injection payload into an id anywhere it's later used as a pathspec or in HTML.
export const TASK_ID_PATTERN = /^[A-Z]{2,8}-\d{4,}$/;

export function isValidTaskId(id: string): boolean {
  return TASK_ID_PATTERN.test(id);
}

// Matches the fixed enum the web UI's new-task form offers (src/server/ui/views/newtask.ts) — both
// `aiqa new` (CLI) and `POST /api/tasks` (API) validate `--risk`/`risk` against this same set so a
// task's risk can never silently drift into free text via one entry point but not the other.
export const RISK_LEVELS = ["low", "medium", "high", "regulated"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];

export function isValidRisk(risk: string): risk is RiskLevel {
  return (RISK_LEVELS as readonly string[]).includes(risk);
}

// Re-exported from ./title (a zero-dependency module — see its comment for why) so existing
// callers can keep importing titleOf from "./task" alongside the rest of the task domain types.
export { titleOf } from "./title";

// FEAT-09 (QA-0061): when a matching (project,type,risk) template is on file (src/core/store.ts's
// loadTaskTemplate), `aiqa new` passes its criteria/testplan lines here so the new task's checklist
// sections start pre-populated instead of empty. Omitting `opts` (or passing empty arrays) now
// emits an honestly-empty section (heading, blank line, next heading) instead of an unfillable
// `- [ ]` placeholder -- that placeholder could never be checked off (parseChecklist never counted
// text-less boxes) and, combined with the `criteria.total === 0` gate in store.ts's
// doneContentProblems, permanently blocked `aiqa done` for any untemplated task (QA-0858 / PC-0401).
export function buildTaskBody(
  data: TaskData,
  title: string,
  description: string,
  opts: { criteria?: string[]; testplan?: string[] } = {}
): string {
  const criteriaLines = opts.criteria && opts.criteria.length > 0 ? opts.criteria.map((c) => `- [ ] ${c}`).join("\n") : "";
  const testplanLines = opts.testplan && opts.testplan.length > 0 ? opts.testplan.map((t) => `- [ ] ${t}`).join("\n") : "";
  return `# ${title}

## Context
${description}

## Acceptance Criteria
${criteriaLines}

## Implementation Notes

## Manual Test Plan
${testplanLines}

## Test Result

## Regression

## Comments

## Evidence

## Links
Repo: ${data.repo}
Branch: ${data.branch}
PR: ${data.pr}
Commit: ${data.commit}

## History
- ${data.created_at}: created
`;
}

export function buildTaskTemplate(data: TaskData, title: string, description: string): string {
  return serializeFrontmatter(data as unknown as Record<string, string>, buildTaskBody(data, title, description));
}

export function comparePriority(a: TaskData, b: TaskData): number {
  return a.priority - b.priority || a.created_at.localeCompare(b.created_at);
}

export function sortTasksByPriority(tasks: TaskData[]): TaskData[] {
  return tasks.slice().sort(comparePriority);
}

const LEGACY_STRING_DEFAULTS: Record<string, string> = {
  type: "",
  project: "",
  risk: "",
  repo: "",
  branch: "",
  commit: "",
  pr: "",
  linear_id: "",
  github_issue: "",
  regression_required: "",
  created_at: "",
  updated_at: "",
};

// Priority parsing shared by every legacy-read path. Rejects any value that is not a plain,
// round-trippable integer literal — the read-side mirror of priority.ts's Number.isSafeInteger
// write-guard — so a hand-corrupted `priority: 1e+21` throws instead of silently parsing back to 1.
export function parsePriority(raw: string | undefined, id: string): number {
  if (!raw) return DEFAULT_PRIORITY;
  if (!/^-?\d+$/.test(raw) || !Number.isSafeInteger(Number(raw))) {
    throw new Error(`Invalid priority in ${id}: ${raw}`);
  }
  return Number(raw);
}

// Risk has never had a DB-level CHECK constraint (and since Phase 10 neither do type/status --
// src/core/db.ts), so a bogus value would otherwise survive silently into SQLite via
// import/migrate. "med" is kept as a
// recognized legacy alias (already an accepted display alias in src/server/ui/util.ts) rather than
// being folded into RISK_LEVELS itself, which would weaken the enum everywhere else (e.g. `aiqa new --risk`).
// Phase 9: also exported for src/core/policy.ts's defaultPolicyForRisk(), so the risk-tier policy
// table resolves a task's risk string through the exact same coercion (and the same "unknown ->
// medium" landing spot) every legacy-read path already uses, rather than re-deriving its own.
const RISK_ALIASES: Record<string, RiskLevel> = { med: "medium" };
export function coerceRisk(risk: string): RiskLevel {
  if (isValidRisk(risk)) return risk;
  return RISK_ALIASES[risk] ?? "medium";
}

// The single legacy-defaulting path. readTask, migrateFromMarkdown, and importFromMarkdown all
// call this, so a legacy file's field defaulting is byte-identical everywhere. Note it does NOT
// default `type`/`status` (LEGACY_STRING_DEFAULTS leaves them "") -- it deliberately declines to
// invent a value for either. Phase 10 dropped the `tasks.type`/`tasks.status` CHECK constraints
// that used to catch that "" on insert/update (src/core/db.ts's dropLegacyTypeStatusChecks), so the
// backstop is now app-level: assertValidKindAndStatus in src/core/store.ts, applied in all four
// write paths (createTask / updateTask / importFromMarkdown / migrateFromMarkdown).
export function coerceTaskData(data: Record<string, string>): TaskData {
  return {
    ...LEGACY_STRING_DEFAULTS,
    ...data,
    priority: parsePriority(data.priority, data.id || "(unknown)"),
    risk: coerceRisk((data.risk ?? LEGACY_STRING_DEFAULTS.risk) as string),
    // parent_id must be null rather than "" when absent: it's a DB foreign key to tasks(id), and an
    // empty string would either violate the FK or (worse) silently match a real row keyed on "".
    parent_id: (data as { parent_id?: string | null }).parent_id || null,
    role: data.role === "epic" ? "epic" : "task",
  } as unknown as TaskData;
}

export function readTask(filePath: string): { data: TaskData; body: string } {
  const raw = fs.readFileSync(filePath, "utf-8");
  const { data, body } = parseFrontmatter(raw);
  if (!data.id) throw new Error(`Task file missing id: ${filePath}`);
  if (!isValidStatus(data.status)) {
    throw new Error(`Invalid status in ${data.id}: ${data.status}`);
  }
  return { data: coerceTaskData(data), body };
}

export function writeTask(filePath: string, data: TaskData, body: string): void {
  const stamped: TaskData = { ...data, updated_at: nowIso() };
  const raw = serializeFrontmatter(stamped as unknown as Record<string, string>, body);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, raw);
}
