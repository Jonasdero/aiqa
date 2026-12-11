import fs from "node:fs";
import path from "node:path";
import type { Database } from "bun:sqlite";
import { DEFAULT_ZONE, isValidZone, RECOVERED_ZONE, requireZone, ZONES, type RequestContext } from "./context";
import {
  getDb,
  nextSeq,
  raiseIdCounterFloor,
  seedAttemptCounter,
  seedPrefixCounter,
  seedQaCounter,
  seedRegressionCounter,
  seedVerificationRunCounter,
} from "./db";
import { computePapercutFingerprint } from "./papercut-fingerprint";
import { parseFrontmatter, serializeFrontmatter } from "./frontmatter";
import { validateParentAssignment, type HierarchyTaskRef } from "./hierarchy";
import { wouldCreateCycle, type DependencyEdge } from "./dependencies";
import { dbPath, evidenceTaskDir, papercutsProjectionPath, regressionsDir, tasksDir, workspaceRoot } from "./paths";
import { withMutationLock } from "./lock";
import { countChecklist, extractSection, latestTestResult, parseBulletLines } from "./sections";
import { isCurrentHead, resolveHeadOnce, resolveRepoRoot, runGitAt } from "./git";
import { changedFilesSince, outOfScopeFiles } from "./scope";
import { CLOSED_STATUSES, STATUSES, ATTENTION_STATUSES, isClosedStatus, isValidStatus } from "./status";
import { isLegalTransition, isValidTaskKind, legalTargets, MOVE_FORBIDDEN_TARGETS, pipelineFor, statusesFor, TASK_KINDS, type Workflow, workflowFor } from "./workflow";
import { coerceRisk, coerceTaskData, isValidTaskId, nowIso, sortTasksByPriority, taskFilePath, titleOf, type TaskData, type TaskType } from "./task";
import { RESERVED_TASK_PREFIXES, type ProjectProfile } from "./project";
import type { TaskTemplate } from "./template";
import { activeLeaseFor, leaseTransitionProblems } from "./leases";
import { sha256Hex } from "./crypto";
import { enqueueOutbox } from "./outbox";
import { redactString, redactValue } from "./redact";
// Phase 8: circular import, same precedent as ./leases above (leases.ts imports
// allocateWithRetry/insertEvent from this module; reviews.ts imports implementationActor/
// currentReviewedState/loadTask/allocateWithRetry/insertEvent from this module). Safe because
// nothing here is called at module-evaluation time, only from within function bodies invoked
// later, after both modules have finished loading.
import { currentValidReview, isImplementer, resolvedImplementerActor, resolvedImplementerPrincipalId } from "./reviews";
// Phase 9: the generalized completion policy. policy.ts imports nothing from this module (only
// ./task), so this is a plain one-way dependency, not one of the deliberate cycles above.
import {
  defaultPolicyForRisk,
  LEGACY_POLICY,
  policyDisableHint,
  policyEquals,
  POLICY_COLUMNS,
  POLICY_KEYS,
  resolveTaskPolicy,
  type TaskPolicy,
} from "./policy";
import {
  renderPapercutsMarkdown,
  type Papercut,
  type PapercutCategory,
  type PapercutSource,
  type PapercutStatus,
} from "./papercut";

type TaskRow = {
  id: string; seq: number; type: string; project: string; status: string; risk: string;
  priority: number; repo: string; branch: string; commit: string; pr: string; linear_id: string;
  github_issue: string; regression_required: string; created_at: string; updated_at: string; body: string;
  parent_id: string | null; role: string; version: number; legacy_id: string | null;
};

// Explicit column list matching TaskRow minus `body` -- used by read-only queries that never
// look at body (rowToTask() doesn't read it) so `body` (the largest column, by far) isn't pulled
// off disk and discarded on every row. `"commit"` is quoted because it's a SQL keyword, matching
// the quoting convention already used by this file's UPDATE/INSERT statements.
const TASK_COLUMNS_NO_BODY =
  'id, seq, type, project, status, risk, priority, repo, branch, "commit", pr, linear_id, ' +
  "github_issue, regression_required, created_at, updated_at, parent_id, role, version, legacy_id";

function rowToTask(row: TaskRow): TaskData {
  return {
    id: row.id, type: row.type as TaskType, project: row.project, status: row.status, risk: row.risk,
    priority: row.priority, repo: row.repo, branch: row.branch, commit: row.commit, pr: row.pr,
    linear_id: row.linear_id, github_issue: row.github_issue, regression_required: row.regression_required,
    created_at: row.created_at, updated_at: row.updated_at,
    parent_id: row.parent_id ?? null, role: row.role === "epic" ? "epic" : "task",
    version: row.version, legacy_id: row.legacy_id ?? null,
  };
}

// Phase 4 optimistic-concurrency error (docs/architecture/agent-work-ledger-plan.md Section 9):
// thrown by updateTask() when a caller's `data.version` doesn't match the row's current version
// (a stale read raced another writer's update). src/server/api.ts's mutate() catches this and maps
// it to HTTP 409, BEFORE the generic "Task not found:"-prefix regex check -- these are deliberately
// two distinct outcomes (404 missing vs. 409 conflict), never conflated.
export class VersionConflictError extends Error {
  readonly code = "version_conflict" as const;
  readonly taskId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
  constructor(taskId: string, expectedVersion: number, actualVersion: number) {
    super(
      `Conflict: ${taskId} was modified by another writer (expected version ${expectedVersion}, ` +
        `current version ${actualVersion}). Re-read the task and retry.`
    );
    this.taskId = taskId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

// Phase 4: `version` is deliberately NOT part of this record -- same precedent Phase 3 set for
// `tasks.zone` (see db.ts's ensureColumns comment): the markdown projection format is unchanged by
// this plan, and this function builds an explicit field-by-field record, so no code change is
// needed here to keep version out of it.
//
// Phase 10 (commit 4): `zone` stays out for the same reason, now load-bearing rather than merely
// historical -- `zone` is an AUTHORIZATION INPUT (it gates which principals may claim/move a task,
// via requireZone), and the markdown projection is hand-editable UNTRUSTED input that
// importFromMarkdown reads back and writes into the DB. If zone were projected here, a hand-edited
// "zone: finance" in a task's .md file would let importFromMarkdown escalate that task into a zone
// the editor was never granted -- silently, since import runs as a local trust-boundary operation
// with no per-field authorization check of its own. Keeping zone OUT of TaskData entirely (rather
// than merely omitting it from this one function) is what makes that omission structural instead of
// something a future refactor could accidentally undo.
export function renderTaskMarkdown(data: TaskData, body: string): string {
  const record: Record<string, string> = {
    id: data.id, type: data.type, project: data.project, status: data.status, risk: data.risk,
    priority: String(data.priority), repo: data.repo, branch: data.branch, commit: data.commit,
    pr: data.pr, linear_id: data.linear_id, github_issue: data.github_issue,
    regression_required: data.regression_required, created_at: data.created_at, updated_at: data.updated_at,
    parent_id: data.parent_id ?? "", role: data.role ?? "task",
    // Task 3 (alias layer): projected so migrateFromMarkdown -- the disaster-recovery path that
    // rebuilds the DB purely from these files -- doesn't destroy an alias that lives only in SQLite.
    // Empty string (never omitted), matching parent_id's own absent-value convention above.
    legacy_id: data.legacy_id ?? "",
  };
  return serializeFrontmatter(record, body);
}

function writeTaskProjection(data: TaskData, body: string): void {
  fs.mkdirSync(tasksDir(), { recursive: true });
  fs.writeFileSync(taskFilePath(data.id), renderTaskMarkdown(data, body));
}

// Recoverable-drift invariant (Global Constraints): the DB transaction is the authoritative,
// atomic write; the projection is a regenerable artifact. If a projection write fails AFTER the
// DB has committed, we do NOT roll back and do NOT fail the command — we warn and let the healing
// paths (`aiqa export markdown` / `aiqa db doctor` / the next write) reconcile. This wrapper is
// used ONLY by the post-commit projection writes; exportAllProjections (the healing path) stays
// strict and throws, so `aiqa export markdown` still fails loudly when it genuinely cannot write.
function exportProjectionOrWarn(id: string, write: () => void): void {
  try {
    write();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `Warning: ${id} saved to database but projection export failed (${msg}). ` +
        "Recoverable drift — run `aiqa export markdown` or `aiqa db doctor`."
    );
  }
}

// ---------------------------------------------------------------------------------------------
// Phase 10 write-path validation: the app-level replacement for the two DB CHECK constraints that
// src/core/db.ts's dropLegacyTypeStatusChecks removes (`tasks.type` and `tasks.status`).
//
// SQLite used to reject a bogus kind or status on every insert/update for free. It no longer does,
// and the reason it can't is structural: since Phase 10 the legal status set depends on the ROW's
// own `type` (`verifying` is legal for an `operations` task and illegal for a `bug`), which a static
// per-column CHECK cannot express. That enforcement therefore has to live here, and it must be
// applied by EVERY path that writes a kind or a status -- createTask, updateTask,
// importFromMarkdown, migrateFromMarkdown. Miss one and that path becomes a silent corruption hole,
// because nothing downstream will catch it.
//
// These messages are now the user's ONLY feedback on a bad kind/status, so each one names the task,
// the offending value, the resolved workflow where relevant, and the full legal set.

function assertValidKind(id: string, kind: string): void {
  if (!isValidTaskKind(kind)) {
    throw new Error(
      `Invalid task kind for ${id}: "${kind}". Must be one of: ${TASK_KINDS.join(", ")}`
    );
  }
}

// Membership only -- "is this status part of this kind's workflow at all". Deliberately NOT a
// transition check: whether a specific from->to MOVE is legal (workflow.ts's isLegalTransition /
// legalTargets edge graph) is a separate concern landing in its own commit, and conflating the two
// here would silently turn every plain field update into a transition check.
function assertStatusInWorkflow(id: string, kind: string, status: string): void {
  if (!isValidStatus(status)) {
    throw new Error(`Invalid status for ${id}: "${status}". Must be one of: ${STATUSES.join(", ")}`);
  }
  // Safe to call workflowFor here ONLY because assertValidKind has already rejected an unknown kind.
  // workflowFor's unknown-kind -> `general` fallback is a READ/routing convenience (see its comment
  // in workflow.ts); reaching it on a write path would silently validate a corrupt kind against the
  // wrong pipeline.
  const workflow = workflowFor(kind);
  const legal = statusesFor(workflow);
  if (!legal.includes(status)) {
    throw new Error(
      `Invalid status for ${id}: "${status}" is not part of the "${workflow}" workflow ` +
        `(task kind "${kind}"). Must be one of: ${legal.join(", ")}`
    );
  }
}

function assertValidKindAndStatus(id: string, kind: string, status: string): void {
  assertValidKind(id, kind);
  assertStatusInWorkflow(id, kind, status);
}

// Phase 10 (commit 4): membership-only check for tasks.zone, same shape/precedent as
// assertValidKind above -- a task's zone must be one of the fixed ZONES entries (never the
// ZONE_WILDCARD grant token; see context.ts's isValidZone comment for why those are distinct).
function assertValidZone(id: string, zone: string, inUse?: ReadonlySet<string>): void {
  if (!isValidZone(zone, inUse)) {
    throw new Error(`Invalid zone for ${id}: "${zone}". Must be one of: ${ZONES.join(", ")}, or a zone already in use`);
  }
}

// Phase 10 (commit 3): THE single transition-authority check -- every legal from->to move for a
// task, of any kind, through any workflow, is decided HERE and nowhere else. This lives inside
// updateTask() (see its call site below), not in src/commands/move.ts's runMove(), specifically so
// `aiqa pass` / `aiqa fail` / `aiqa done` inherit it for free: every one of those commands already
// funnels its status write through loadTask() -> ...mutate... -> updateTask() like every other
// mutating command in this file, so putting the check in this one chokepoint means zero code
// changes to pass.ts/fail.ts/done.ts are needed for them to also respect the workflow edge graph.
// Their own existing status preconditions (e.g. "must currently be ready_for_manual_test to pass")
// are a different, narrower kind of check on top of this one -- strictly tighter than the graph,
// never in conflict with it -- and are deliberately left completely untouched.
//
// The identity edge (from === to) is ALWAYS legal (isLegalTransition returns true for it without
// even consulting the materialized edge map -- see workflow.ts). This is load-bearing here: every
// non-status-changing updateTask() call -- a comment, a checkbox toggle, a priority bump, a
// scope-set, createRegression's regression_add follow-up write -- passes the task's UNCHANGED
// status straight through this same assert, and must keep sailing through it as a no-op.
function assertTransition(id: string, kind: string, workflow: Workflow, from: string, to: string): void {
  if (isLegalTransition(workflow, from, to)) return;
  // The error message is the caller's only feedback about what WOULD have been legal -- so it
  // carries the task id, its kind, the resolved workflow, both endpoints of the attempted move,
  // and the full sorted set of legal targets from `from` (legalTargets already returns them sorted).
  const legal = legalTargets(workflow, from);
  throw new Error(
    `Illegal transition for ${id} (kind "${kind}", workflow "${workflow}"): ${from} -> ${to} is not a ` +
      `legal move. Legal targets from "${from}": ${legal.join(", ")}`
  );
}

const INSERT_TASK = `INSERT INTO tasks
  (id,seq,type,project,status,risk,priority,repo,branch,"commit",pr,linear_id,github_issue,regression_required,created_at,updated_at,body,parent_id,role,zone,legacy_id)
  VALUES ($id,$seq,$type,$project,$status,$risk,$priority,$repo,$branch,$commit,$pr,$linear_id,$github_issue,$regression_required,$created_at,$updated_at,$body,$parent_id,$role,$zone,$legacy_id)`;

// Phase 10 (commit 4): `zone` is an EXPLICIT EXTRA ARGUMENT, not a TaskData field. Adding it to
// TaskData would widen the markdown-projection surface (renderTaskMarkdown builds its record from
// TaskData's fields), and zone must stay OUT of that projection -- see renderTaskMarkdown's comment
// for why. Defaults to DEFAULT_ZONE so every pre-Phase-10 caller of taskParams (there were none
// omitting a zone before, since the column didn't exist) keeps landing 'local', identical to the
// column's own DEFAULT.
// Resolves which id prefix a new task's id should use: the project's own --prefix (aiqa project
// set --prefix, migration 009) when one is recorded, else the original "QA" default -- so every
// project profile created before this feature, or never profiled at all, keeps allocating QA-####
// ids unchanged. Reads project_profiles directly on the caller's own already-open `db` handle
// (not loadProjectProfile, which opens/closes its own connection) so this can run inside the same
// allocateWithRetry transaction as the id allocation and insert below.
function resolveTaskPrefix(db: Database, project: string): string {
  const row = db.query("SELECT prefix FROM project_profiles WHERE project=$project").get({ $project: project }) as
    | { prefix: string | null }
    | null;
  return row?.prefix || "QA";
}

// Allocates a new task id for `project`, honoring its recorded --prefix (resolveTaskPrefix above)
// while keeping `tasks.seq` (the UNIQUE, globally-monotonic ordering column every ORDER BY seq
// query relies on) on the single pre-existing "QA" durable counter regardless of which prefix the
// id itself uses -- two different prefixes each starting their own id numbering at 0001 would
// otherwise collide on that UNIQUE column. The id's own numeric suffix comes from a SEPARATE
// per-prefix counter (same id_counters table, migration 008) that only advances when a task is
// actually allocated under that prefix, so a fresh prefix starts at 0001 and two prefixes never
// share or skip numbers. For the default "QA" prefix this collapses back to exactly the original
// single-counter behavior (rowSeq and the id suffix are the same nextSeq call).
function allocateTaskId(db: Database, project: string): { id: string; seq: number } {
  const prefix = resolveTaskPrefix(db, project);
  const rowSeq = nextSeq(db, "QA", () => seedQaCounter(db));
  const idSeq = prefix === "QA" ? rowSeq : nextSeq(db, prefix, () => seedPrefixCounter(db, prefix));
  return { id: `${prefix}-${String(idSeq).padStart(4, "0")}`, seq: rowSeq };
}

// `legacyId` is a trailing optional parameter, defaulting to null (no alias): the only caller that
// ever passes a non-null value is migrateFromMarkdown, reading a projection's own `legacy_id:`
// field back (Task 3) -- createTask's normal path never sets one, matching today's behavior.
function taskParams(id: string, seq: number, f: Omit<TaskData, "id">, body: string, zone: string = DEFAULT_ZONE, legacyId: string | null = null) {
  return {
    $id: id, $seq: seq, $type: f.type, $project: f.project, $status: f.status, $risk: f.risk,
    $priority: f.priority, $repo: f.repo, $branch: f.branch, $commit: f.commit, $pr: f.pr,
    $linear_id: f.linear_id, $github_issue: f.github_issue, $regression_required: f.regression_required,
    $created_at: f.created_at, $updated_at: f.updated_at, $body: body,
    $parent_id: f.parent_id ?? null, $role: f.role ?? "task", $zone: zone, $legacy_id: legacyId,
  };
}

// The actor/session-id concept every event and verification run gets stamped with (QA-0059),
// reusing the identity notion already established elsewhere in this repo -- `aiqa papercut add
// --session-id` and `aiqa next --role`'s claimTask (both an operator-supplied "who is this" string)
// -- rather than inventing a second one. Read from the environment (not a per-command flag) so
// every store.ts write path that goes through insertEvent/createVerificationRun picks it up
// transparently, with zero changes needed in the many command modules that call them. AIQA_ACTOR is
// checked first as the explicit name for this concept; AIQA_SESSION_ID (the name already used by
// `aiqa next --session-id`) is the fallback so a caller that already exports one env var for session
// tracking doesn't need to export a second, differently-named one just for this policy. Deliberately
// has NO further fallback (e.g. a pid-based default like next.ts's fallbackSessionId): that fallback
// exists there to make concurrent claims attributable, but here a synthesized default would make
// every un-configured caller in the same process look like the same actor, which is exactly the
// false signal the independent-review policy below must not act on. Returning null when unset lets
// that check fail open (skip, don't block) on missing evidence instead.
//
// Precedence (Phase 3, FIX F5): an explicit, non-empty RequestContext.actor -- set by a
// principal-authenticated caller, or by src/commands/next.ts's localHumanContext() -- always wins
// when present. Falling back to the raw AIQA_ACTOR/AIQA_SESSION_ID env read preserves today's
// behavior unchanged for every call site that doesn't yet thread a RequestContext through (this
// phase only threads it through claimTask/next.ts; every other insertEvent call site keeps working
// exactly as before via this fallback).
export function resolveActor(ctx?: RequestContext): string | null {
  if (ctx?.actor && ctx.actor.trim().length > 0) return ctx.actor.trim();
  if (ctx?.principalId) return null;
  const raw = process.env.AIQA_ACTOR || process.env.AIQA_SESSION_ID;
  return raw && raw.trim().length > 0 ? raw.trim() : null;
}

export function insertEvent(
  db: Database,
  command: string,
  taskId: string | null,
  detail: Record<string, unknown>,
  ctx?: RequestContext
): void {
  const redactedDetail = redactValue(ctx?.principalId ? { ...detail, principal_id: ctx.principalId } : detail);
  // zone is the task's placement zone at write time, so the history stays visible to that zone after the task row is gone.
  db.query("INSERT INTO events (at,command,task_id,detail,actor,zone) VALUES ($at,$command,$task_id,$detail,$actor,(SELECT zone FROM tasks WHERE id=$task_id))").run({
    $at: nowIso(), $command: command, $task_id: taskId, $detail: JSON.stringify(redactedDetail), $actor: redactString(resolveActor(ctx) ?? "") || null,
  });
}

// Retryable = a duplicate-id collision (two writers computed the same MAX(seq)+1) OR a busy/locked
// database. busy_timeout=5000 makes most cross-process contention block-then-succeed rather than
// surface, but a genuine SQLITE_BUSY / "database is locked" can still escape after the timeout, so
// the bounded retry loop covers it too (finding 8), not just UNIQUE-constraint failures.
function isRetryable(err: unknown): boolean {
  return err instanceof Error && /UNIQUE constraint|SQLITE_BUSY|database is locked|database table is locked/i.test(err.message);
}

const MAX_ALLOCATE_ATTEMPTS = 5;

// Shared retry-loop wrapper for the "SELECT MAX(seq)+1, then INSERT" allocation pattern used by
// createTask, createRegression, createPapercut, and promotePapercut. `fn` is the transaction body
// (unique per call site); this helper owns only the cross-cutting bits: wrapping it in
// db.transaction, running it immediately, and retrying up to MAX_ALLOCATE_ATTEMPTS times on a
// retryable collision (see isRetryable above) before letting the error propagate.
export function allocateWithRetry<T>(db: Database, fn: () => T): T {
  const tx = db.transaction(fn);
  for (let attempt = 0; ; attempt++) {
    try {
      return tx.immediate();
    } catch (err) {
      if (isRetryable(err) && attempt < MAX_ALLOCATE_ATTEMPTS) continue;
      throw err;
    }
  }
}

// Sentinel id for a not-yet-allocated child in createTask's parent-assignment check: the new
// task's real id (QA-NNNN) isn't known until the seq is computed inside this same transaction, but
// validateParentAssignment needs SOME childId to reason about self-reference / "already has
// children" / "child is an epic". A sentinel that can never collide with a real QA-#### id lets us
// reuse the one shared hierarchy.ts validator instead of duplicating its checks here.
const PENDING_CHILD_SENTINEL = "__pending_child__";

// Reopening guard: an epic that reached 'done' already passed the DoD gate below, which itself
// requires every existing child to be done. Letting a new child appear underneath it afterwards —
// via createTask --parent, or setParent — would silently put a finished epic back into an
// incomplete state without ever explicitly reopening it. Reject instead of silently reopening: the
// caller must move the epic off 'done' first if they truly want to grow its child set further.
function assertParentNotDone(db: Database, parentId: string): void {
  const parent = db.query("SELECT status FROM tasks WHERE id=?").get(parentId) as { status: string } | null;
  if (parent && parent.status === "done") {
    throw new Error(`Parent task ${parentId} is already done; cannot assign it new children (move it off done first)`);
  }
}

// Phase 9 creation defaults. `ctx` is a NEW OPTIONAL TRAILING parameter, so every existing caller
// (`aiqa new`, `POST /api/tasks`, `importFromMarkdown`, `createRegression`'s promote path) is
// unchanged: an absent ctx resolves principalType "human" -> LEGACY_POLICY -> NO `task_policy` ROW
// WRITTEN AT ALL, which is byte-for-byte today's behavior.
//
// Deliberately `ctx?.principalType ?? "human"` rather than a `ctx = localHumanContext()` default:
// localHumanContext() THROWS in service mode (src/core/context.ts), so a defaulted call from a
// daemon-hosted creation path would crash instead of falling back to the human/legacy branch. The
// resolved principal type is identical either way.
//
// Honest limitation, documented rather than implied: the agent/service branch has NO reachable
// production caller in Phase 9 (the local CLI is human; the legacy `/api/tasks` route is
// shared-token with no principal; `/api/v1` task creation is Phase 13). It ships unit-tested-only
// ahead of its consumer -- the same deliberate posture as Phase 6's leases-alongside-claimTask.
// Phase 13 threads `ctx` into HTTP task creation and this goes live with no further policy changes.
//
// Also recorded as an OPEN QUESTION (see the plan doc's Phase 9 section): keying tier defaults on
// the CREATING principal conflates author with implementer, so the common flow (a human files a
// task, an agent picks it up via `aiqa next`) yields LEGACY_POLICY and never receives safe defaults.
export function createTask(
  fields: Omit<TaskData, "id">,
  body: string,
  detail: Record<string, unknown>,
  ctx?: RequestContext,
  // Phase 10 (commit 4): NEW OPTIONAL TRAILING parameter, defaulting to DEFAULT_ZONE -- every
  // existing caller (aiqa new before --zone existed, POST /api/tasks, importFromMarkdown's sibling
  // migrateFromMarkdown/promotePapercut call sites, which pass their own zone or omit it) keeps
  // compiling and keeps landing zone='local', identical to the column's own DEFAULT.
  zone: string = DEFAULT_ZONE
): string {
  // Phase 10 (see assertValidKindAndStatus above): validated BEFORE the connection is even opened,
  // so a bad kind/status costs no DB work and no id allocation. The task has no id yet, hence the
  // "(new task)" label -- everything else in the message (the offending value, the workflow, the
  // legal set) is the same as on the other three write paths.
  assertValidKindAndStatus("(new task)", fields.type, fields.status);
  assertValidZone("(new task)", zone);
  const redactedBody = redactString(body);
  const redactedFields = redactValue(fields, { keyAware: false });
  const db = getDb();
  try {
    const id = allocateWithRetry(db, (): string => {
      if (ctx) {
        requireZone(ctx, zone);
        const parentZone = fields.parent_id ? taskZoneOrNull(db, fields.parent_id) : null;
        if (parentZone !== null) requireZone(ctx, parentZone);
      }
      if (fields.parent_id) {
        const existing = db.query("SELECT id, role, parent_id FROM tasks").all() as HierarchyTaskRef[];
        const refs: HierarchyTaskRef[] = [
          ...existing,
          { id: PENDING_CHILD_SENTINEL, role: fields.role ?? "task", parent_id: null },
        ];
        validateParentAssignment(PENDING_CHILD_SENTINEL, fields.parent_id, refs);
        assertParentNotDone(db, fields.parent_id);
      }
      // Durable counter (db.ts's id_counters, migration 008): never re-derives "next" from the
      // live `tasks` table alone, so a deleted task's id can never be handed out again, even after
      // `aiqa outbox prune` and `events` both stop remembering it (a fresh counter row IS the
      // memory from then on). allocateTaskId resolves the project's own --prefix (migration 009),
      // defaulting to "QA".
      const { id: newId, seq } = allocateTaskId(db, fields.project);
      db.query(INSERT_TASK).run(taskParams(newId, seq, redactedFields, redactedBody, zone));
      // Inside the SAME allocateWithRetry transaction as the tasks INSERT: a task and its derived
      // policy row can never half-land. A derived policy equal to LEGACY_POLICY writes NO row at
      // all, so "no row" keeps meaning exactly "legacy/lenient" (resolveTaskPolicy's rule).
      const derived = (ctx?.principalType ?? "human") === "human" ? LEGACY_POLICY : defaultPolicyForRisk(fields.risk);
      if (!policyEquals(derived, LEGACY_POLICY)) insertTaskPolicyRow(db, newId, derived, nowIso());
      insertEvent(db, "new", newId, detail, ctx);
      enqueueOutbox(db, {
        eventType: "task.created",
        aggregateType: "task",
        aggregateId: newId,
        discriminator: "created",
        payload: { task_id: newId, task_type: fields.type, state: fields.status },
      });
      if (fields.status === "ready_for_ai") {
        enqueueOutbox(db, {
          eventType: "task.ready_for_ai",
          aggregateType: "task",
          aggregateId: newId,
          discriminator: `version-${0}`,
          payload: { task_id: newId, from_state: "created", state: "ready_for_ai" },
        });
      }
      return newId;
    });
    exportProjectionOrWarn(id, () => writeTaskProjection({ ...redactedFields, id }, redactedBody));
    return id;
  } finally {
    db.close();
  }
}

// Alias resolution for the per-project prefix rename (migration 009's backfill-prefix-renumber.ts
// + migration 010's tasks.legacy_id). `WHERE id=?1 UNION ALL WHERE legacy_id=?1 LIMIT 1` rather
// than a single `WHERE id=? OR legacy_id=?`: the canonical id must always win when a live id
// happens to equal another row's legacy_id (an adversarial-looking but real possibility once
// legacy_id is populated by a bulk script), and UNION ALL with two ordered branches plus LIMIT 1
// makes that precedence explicit instead of leaving it to SQLite's OR-plan, which the schema gives
// no guarantee about. Returns the input unchanged when nothing matches, so "not found" behavior at
// every call site is unchanged (the caller's own 404/"Task not found" error still fires downstream).
function resolveTaskId(db: Database, id: string): string {
  const row = db
    .query(
      "SELECT id FROM (SELECT id, 0 AS r FROM tasks WHERE id=$id UNION ALL SELECT id, 1 AS r FROM tasks WHERE legacy_id=$id) ORDER BY r LIMIT 1"
    )
    .get({ $id: id }) as { id: string } | null;
  return row ? row.id : id;
}

// The small CLI-layer helper the plan calls for: used by the handful of commands that take a task
// id positionally but don't route through loadTask/loadTaskWith/updateTask (e.g. taskExists-based
// existence checks in link.ts/depends.ts/verify.ts/evidence.ts). Opens its own connection, same
// shape as taskExists below, rather than requiring callers to thread a `db` handle through.
export function requireTaskId(id: string): string {
  const db = getDb();
  try {
    return resolveTaskId(db, id);
  } finally {
    db.close();
  }
}

export function taskExists(id: string): boolean {
  const db = getDb();
  try {
    return db
      .query(
        "SELECT 1 FROM (SELECT id, 0 AS r FROM tasks WHERE id=$id UNION ALL SELECT id, 1 AS r FROM tasks WHERE legacy_id=$id) ORDER BY r LIMIT 1"
      )
      .get({ $id: id }) != null;
  } finally {
    db.close();
  }
}

export function loadTask(id: string): { data: TaskData; body: string } {
  const db = getDb();
  try {
    const resolvedId = resolveTaskId(db, id);
    const row = db.query("SELECT * FROM tasks WHERE id=?").get(resolvedId) as TaskRow | null;
    if (!row) throw new Error(`Task not found: ${id}`);
    return { data: rowToTask(row), body: row.body };
  } finally {
    db.close();
  }
}

// Shared per-task row cleanup: removes every row in every table that references tasks(id) for one
// task, then the tasks row itself. Both deleteTask (per id in its cascade set) and deleteProject
// (per id belonging to the project) call this so the list of dependent tables lives in exactly one
// place. Table list confirmed against db.ts CREATE TABLE statements: regressions, task_dependencies
// (both directions), task_related (both directions), verification_runs, task_scope, task_policy,
// attempts. `events` is intentionally excluded (audit trail). tasks.parent_id is handled by the
// defensive NULL-out below (detaching any surviving row still pointing at this id) so the parent_id
// FK never fires mid-transaction (foreign_keys is ON — see openConnection in db.ts). Must be run
// INSIDE a transaction by the caller.
//
// Cannot lower any id_counters row: this function DELETEs from the per-space tables (tasks,
// attempts, reviews, regressions, verification_runs, task_leases) but never touches id_counters,
// so both of its callers (deleteTask, deleteProject) leave every durable counter exactly where it
// was -- the whole point of the counter living in its own table nothing here reaches into.
function deleteTaskRows(db: Database, id: string): void {
  // Pin the task's events to its final zone: once the row is gone, events.zone is all that tells
  // GET /api/v1/events which zone may still read this history.
  db.query("UPDATE events SET zone=(SELECT zone FROM tasks WHERE id=$id) WHERE task_id=$id").run({ $id: id });
  // FIX B1 (Phase 6): task_leases.task_id REFERENCES tasks(id), so lease rows must be gone before
  // the tasks row itself is deleted below -- foreign_keys is ON (see openConnection in db.ts).
  // Deleted FIRST, ahead of every other dependent table, out of caution (no ordering dependency on
  // the others, but this keeps the FK-hazard cleanup visually first in the function).
  db.query("DELETE FROM task_leases WHERE task_id=?").run(id);
  // Phase 11: task_links.task_id REFERENCES tasks(id), so remove external-link rows alongside the
  // other FK-backed ledgers before deleting the task. deleteProject shares this helper.
  db.query("DELETE FROM task_links WHERE task_id=?").run(id);
  // Phase 8: reviews.task_id REFERENCES tasks(id) -- same FK-hazard reasoning as task_leases above,
  // deleted alongside it, ahead of every other dependent table.
  db.query("DELETE FROM reviews WHERE task_id=?").run(id);
  db.query("DELETE FROM regressions WHERE task_id=?").run(id);
  db.query("DELETE FROM task_dependencies WHERE task_id=? OR depends_on_id=?").run(id, id);
  db.query("DELETE FROM task_related WHERE task_id=? OR related_id=?").run(id, id);
  db.query("DELETE FROM verification_runs WHERE task_id=?").run(id);
  db.query("DELETE FROM task_scope WHERE task_id=?").run(id);
  db.query("DELETE FROM task_policy WHERE task_id=?").run(id);
  db.query("DELETE FROM attempts WHERE task_id=?").run(id);
  // Bump-only (no CAS -- this is a multi-row detach with no single "expected version" to check).
  db.query("UPDATE tasks SET parent_id=NULL, version = version + 1 WHERE parent_id=?").run(id);
  db.query("DELETE FROM tasks WHERE id=?").run(id);
}

// Destructive task deletion — the counterpart the workflow-gated status transitions never provided
// (a task could reach 'archived' but never actually be removed). All DB work happens in ONE
// transaction, mirroring the other mutations in this file. The `events` audit trail is deliberately
// NOT touched (it's the historical record); instead a single `task_deleted` event is logged naming
// every id removed. With cascade, the task's whole descendant subtree (parent_id chain) is removed
// leaves-first so no FK-referencing row is ever left dangling mid-transaction (foreign_keys is ON —
// see openConnection in db.ts). Returns the ids actually deleted (the task, plus descendants when
// cascading), so callers can report exactly what was removed.
export function deleteTask(rawId: string, opts: { cascade?: boolean; ctx?: RequestContext } = {}): string[] {
  const db = getDb();
  try {
    // Resolve a legacy alias to its canonical id ONCE, up front -- everything below (child query,
    // discovered set, deleteTaskRows, insertEvent, projection/evidence cleanup) must operate on the
    // real row, never the alias, or deletion silently no-ops on the alias while forging an audit
    // event under the wrong task_id.
    const id = requireTaskId(rawId);
    let discovered: string[] = [];
    let regressionIds: string[] = [];
    const tx = db.transaction(() => {
      const root = db.query("SELECT id FROM tasks WHERE id=?").get(id);
      if (!root) throw new Error(`Task not found: ${rawId}`);
      const directChildren = (db.query("SELECT id FROM tasks WHERE parent_id=?").all(id) as { id: string }[]).map((r) => r.id);
      if (directChildren.length > 0 && !opts.cascade) {
        throw new Error(`Cannot delete ${id}: it has ${directChildren.length} child task(s). Pass --cascade to delete them too.`);
      }
      discovered = [id];
      if (opts.cascade) {
        for (let i = 0; i < discovered.length; i++) {
          const kids = db.query("SELECT id FROM tasks WHERE parent_id=?").all(discovered[i]) as { id: string }[];
          discovered.push(...kids.map((r) => r.id));
        }
      }
      if (opts.ctx) {
        for (const taskId of discovered) {
          const row = db.query("SELECT zone FROM tasks WHERE id=?").get(taskId) as { zone: string };
          requireZone(opts.ctx, row.zone);
        }
      }
      regressionIds = (db.query(`SELECT id FROM regressions WHERE task_id IN (${discovered.map(() => "?").join(",")})`)
        .all(...discovered) as { id: string }[]).map((r) => r.id);
      // Logged BEFORE the rows go: insertEvent stamps the task's zone from its live row.
      insertEvent(db, "task_deleted", id, { cascade: !!opts.cascade, deleted: discovered }, opts.ctx);
      for (const delId of [...discovered].reverse()) deleteTaskRows(db, delId);
    });
    tx.immediate();

    // Post-commit projection/evidence cleanup — the DB transaction is authoritative; a missing file
    // here must never throw (fs.rmSync force ignores ENOENT, and the wrapper swallows anything else).
    for (const delId of discovered) {
      try {
        fs.rmSync(taskFilePath(delId), { force: true });
      } catch {
        /* projection already gone / unwritable — nothing to reconcile, the row is what matters */
      }
      try {
        fs.rmSync(evidenceTaskDir(delId), { recursive: true, force: true });
      } catch {
        /* evidence dir already gone / unwritable */
      }
    }
    for (const regId of regressionIds) {
      try {
        fs.rmSync(path.join(regressionsDir(), `${regId}.md`), { force: true });
      } catch {
        /* projection already gone / unwritable — nothing to reconcile, the row is what matters */
      }
    }

    return discovered;
  } finally {
    db.close();
  }
}

// Destructive whole-project deletion: removes every task belonging to `name` (via the shared
// deleteTaskRows helper), plus the project's own project_profiles and task_templates rows, all in
// one transaction, and logs a single `project_deleted` event. `papercuts` rows are deliberately left
// untouched — that table is a separate friction log keyed by its own project column, not part of a
// project's task/config data, and outlives the project it was filed under. Throws
// `Project not found: ${name}` (mirroring loadTask's shape, which the server maps to 404) only when
// the name matches no tasks AND no profile/templates, so deleting a config-only project still works.
export function deleteProject(name: string, ctx?: RequestContext): { deletedTasks: number } {
  const db = getDb();
  try {
    // Everything is discovered and authorized INSIDE the write transaction: a task inserted (or
    // moved into another zone) after a caller's own pre-check is still seen and still zone-checked.
    let ids: string[] = [];
    let regressionIds: string[] = [];
    const tx = db.transaction(() => {
      ids = (db.query("SELECT id FROM tasks WHERE project=?").all(name) as { id: string }[]).map((r) => r.id);
      const hasProfile = db.query("SELECT 1 FROM project_profiles WHERE project=?").get(name) != null;
      const hasTemplates = db.query("SELECT 1 FROM task_templates WHERE project=? LIMIT 1").get(name) != null;
      if (ids.length === 0 && !hasProfile && !hasTemplates) {
        throw new Error(`Project not found: ${name}`);
      }
      if (ctx) for (const id of ids) requireCurrentTaskZone(db, id, ctx);
      regressionIds = (db.query(`SELECT id FROM regressions WHERE task_id IN (${ids.map(() => "?").join(",")})`)
        .all(...ids) as { id: string }[]).map((r) => r.id);
      // deleteTaskRows also NULLs out any (defensively, possibly cross-project) task still pointing
      // at each deleted id via parent_id, so no parent_id FK is left dangling mid-transaction.
      for (const id of ids) deleteTaskRows(db, id);
      db.query("DELETE FROM project_profiles WHERE project=?").run(name);
      db.query("DELETE FROM task_templates WHERE project=?").run(name);
      insertEvent(db, "project_deleted", null, { project: name, deletedTasks: ids.length }, ctx);
    });
    tx.immediate();

    // Post-commit projection/evidence cleanup, same approach as deleteTask: the DB transaction is
    // authoritative; a missing/unwritable file here must never throw.
    for (const id of ids) {
      try {
        fs.rmSync(taskFilePath(id), { force: true });
      } catch {
        /* projection already gone / unwritable — the row deletion is what matters */
      }
      try {
        fs.rmSync(evidenceTaskDir(id), { recursive: true, force: true });
      } catch {
        /* evidence dir already gone / unwritable */
      }
    }
    for (const regId of regressionIds) {
      try {
        fs.rmSync(path.join(regressionsDir(), `${regId}.md`), { force: true });
      } catch {
        /* projection already gone / unwritable */
      }
    }

    return { deletedTasks: ids.length };
  } finally {
    db.close();
  }
}

// Phase 4 optimistic concurrency (docs/architecture/agent-work-ledger-plan.md Section 9): this is
// the ONE enforced CAS-conflict-detection site for `tasks` -- every mutating command and HTTP
// write handler funnels through loadTask() -> ...mutate... -> updateTask(), and loadTask() now
// populates `data.version` off the real row, so all of them get real CAS with zero call-site
// changes (see TaskData.version's comment in task.ts). `data.version` is read as the CALLER'S
// expected version, never re-derived here.
//
// Fail-open, intentional: if `data.version` is undefined (a synthetic/hand-built TaskData, mostly
// in tests -- see TaskData.version's comment), the pre-check and the CAS predicate are both
// skipped: the update is unconditional (no conflict is possible to detect), matching pre-Phase-4
// behavior exactly for any caller that doesn't carry a version.
//
// FIX F3: this transaction runs `.immediate()` (matching allocateWithRetry's existing precedent in
// this file for read-then-write transactions), not a plain deferred db.transaction()/tx(). A
// deferred transaction only takes its write lock at the first write statement, which would let the
// pre-check SELECT below observe a since-changed row without ever holding a lock across the gap to
// the UPDATE -- an immediate transaction takes the RESERVED lock at BEGIN, before the SELECT runs,
// so the read-then-write pair is atomic against any other real writer on this database.
export function updateTask(
  id: string,
  data: TaskData,
  body: string,
  command: string,
  detail: Record<string, unknown>,
  // Phase 10 (commit 3): NEW OPTIONAL TRAILING parameter -- every existing call site (createTask's
  // callers never call updateTask directly, but every command module that DOES: move.ts, done.ts,
  // fail.ts, pass.ts, comment.ts, priority.ts, criteria.ts, link.ts, regression.ts's follow-up
  // write, setParent, etc.) keeps compiling and behaving unchanged with this omitted. Only
  // src/commands/move.ts's runMove() passes `{ forceTransition: true }`, and only when its own
  // admin:policies-scoped --force flag was supplied (see runMove's comment on exactly what --force
  // does and does not bypass).
  options?: { forceTransition?: boolean; ctx?: RequestContext }
): void {
  // Phase 10 (see assertValidKindAndStatus above). Validated UNCONDITIONALLY against the NEW
  // `data.type`, and deliberately NOT skipped when the status is unchanged. The UPDATE below writes
  // `type=$type`, so ANY caller can change a task's kind in the same write that carries its status
  // -- and a kind change alone can strand a status that was perfectly legal a moment ago (a
  // `verifying` operations task retyped to `bug` lands on a status the `development` pipeline does
  // not contain). Gating this on `from !== to` would let exactly that case sail through, because the
  // status field itself never changed.
  const redactedData = redactValue(data, { keyAware: false }) as TaskData;
  assertValidKindAndStatus(id, redactedData.type, redactedData.status);
  const redactedBody = redactString(body);
  const db = getDb();
  const updated_at = nowIso();
  try {
    // Resolved OUTSIDE the transaction below (a plain read, no write yet to serialize against) so
    // every use of the task's real row id -- the pre-check SELECT, the UPDATE's WHERE, and the
    // post-commit projection write -- targets the SAME resolved id an old QA-#### alias maps to.
    const resolvedId = resolveTaskId(db, id);
    const tx = db.transaction(() => {
      // Read the pre-update status BEFORE the UPDATE below overwrites it — the implementation-attempt
      // ledger (FEAT-11, QA-0063) needs to compare "where the task was" against "where it's going" to
      // decide whether a task just entered/left active work, and that comparison must happen inside
      // the same transaction as the write it's reacting to (see handleAttemptTransition below), not as
      // a separate racy read before/after this call.
      const prevRow = db.query("SELECT status, version FROM tasks WHERE id=?").get(resolvedId) as
        { status: string; version: number } | null;
      if (!prevRow) throw new Error(`Task not found: ${id}`);
      requireCurrentTaskZone(db, resolvedId, options?.ctx);
      const prevStatus = prevRow.status;

      // Phase 10 (commit 3): THE single transition-authority check (assertTransition, defined
      // above near assertValidKindAndStatus) -- runs inside this SAME immediate transaction, right
      // where prevStatus is available, so it observes the exact from-status this write is racing
      // against. Skipped ONLY when the caller passed { forceTransition: true } (move.ts's
      // admin:policies-gated --force) -- everything else in this function (kind/status membership
      // via assertValidKindAndStatus above, the CAS/version check below, the UPDATE's own
      // constraints) still runs unconditionally even under force.
      if (!options?.forceTransition) {
        assertTransition(id, redactedData.type, workflowFor(redactedData.type), prevStatus, redactedData.status);
      }

      const expected = data.version;
      if (expected !== undefined && prevRow.version !== expected) {
        throw new VersionConflictError(id, expected, prevRow.version);
      }

      const info = db.query(
        `UPDATE tasks SET type=$type, project=$project, status=$status, risk=$risk, priority=$priority,
         repo=$repo, branch=$branch, "commit"=$commit, pr=$pr, linear_id=$linear_id, github_issue=$github_issue,
         regression_required=$regression_required, updated_at=$updated_at, body=$body, version = version + 1
         WHERE id=$id${expected !== undefined ? " AND version=$expected" : ""}`
      ).run({
        $id: resolvedId, $type: redactedData.type, $project: redactedData.project, $status: redactedData.status, $risk: redactedData.risk,
        $priority: redactedData.priority, $repo: redactedData.repo, $branch: redactedData.branch, $commit: redactedData.commit, $pr: redactedData.pr,
        $linear_id: redactedData.linear_id, $github_issue: redactedData.github_issue, $regression_required: redactedData.regression_required,
        $updated_at: updated_at, $body: redactedBody,
        ...(expected !== undefined ? { $expected: expected } : {}),
      });
      if (info.changes === 0) {
        // FIX F2: the pre-check above passed (or was skipped), yet the UPDATE matched zero rows --
        // the row must have been concurrently deleted between the two statements. Re-read to
        // disambiguate rather than assuming either outcome: a vanished row is still "Task not
        // found" (404), never a VersionConflictError with a fabricated/null actualVersion.
        const afterRow = db.query("SELECT version FROM tasks WHERE id=?").get(resolvedId) as { version: number } | null;
        if (!afterRow) throw new Error(`Task not found: ${id}`);
        throw new VersionConflictError(id, expected ?? prevRow.version, afterRow.version);
      }
      insertEvent(db, command, resolvedId, detail, options?.ctx);
      handleAttemptTransition(db, resolvedId, redactedData, prevStatus, command, detail, updated_at, options?.ctx);
      const nextVersion = prevRow.version + 1;
      if (redactedData.status === "ready_for_ai" && prevStatus !== redactedData.status) {
        enqueueOutbox(db, {
          eventType: "task.ready_for_ai",
          aggregateType: "task",
          aggregateId: resolvedId,
          discriminator: `version-${nextVersion}`,
          payload: { task_id: resolvedId, from_state: prevStatus, state: redactedData.status },
        });
      }
      if (redactedData.status === "blocked" && prevStatus !== redactedData.status) {
        enqueueOutbox(db, {
          eventType: "task.blocked",
          aggregateType: "task",
          aggregateId: resolvedId,
          discriminator: `version-${nextVersion}`,
          payload: { task_id: resolvedId, from_state: prevStatus, state: redactedData.status },
        });
      }
      if (redactedData.status === "done" && prevStatus !== redactedData.status) {
        enqueueOutbox(db, {
          eventType: "task.completed",
          aggregateType: "task",
          aggregateId: resolvedId,
          discriminator: `version-${nextVersion}`,
          payload: { task_id: resolvedId, from_state: prevStatus, state: redactedData.status },
        });
      }
    });
    tx.immediate();
    exportProjectionOrWarn(resolvedId, () => writeTaskProjection({ ...redactedData, id: resolvedId, updated_at }, redactedBody));
  } finally {
    db.close();
  }
}

// `aiqa next --role` claiming support (QA-0048). A claim is a short-lived reservation stamped
// directly on the tasks row — claimed_by holds the claiming session id (the same concept as
// `aiqa papercut add --session-id`), claimed_until an ISO timestamp past which the claim is
// ignored even if never explicitly released. The TTL/expiry POLICY (how long a claim lasts) lives
// in src/commands/next.ts, which owns claiming behavior; store.ts only offers the two race-free
// primitives claiming needs: "which of these ids are actively claimed right now" and "atomically
// claim this one id if it isn't".
export function activeClaims(ids: string[], now: string): Set<string> {
  if (ids.length === 0) return new Set();
  const db = getDb();
  try {
    const placeholders = ids.map((_, i) => `$id${i}`).join(",");
    const params: Record<string, string> = {};
    ids.forEach((id, i) => { params[`$id${i}`] = id; });
    const rows = db.query(`SELECT id, claimed_until FROM tasks WHERE id IN (${placeholders})`).all(params) as
      { id: string; claimed_until: string | null }[];
    return new Set(rows.filter((r) => r.claimed_until !== null && r.claimed_until > now).map((r) => r.id));
  } finally { db.close(); }
}

// Atomically claims `id` for `sessionId` until `until` (ISO timestamp), succeeding only if the row
// currently has no live claim. The "is it claimed" check and the write happen in the same UPDATE
// statement — SQLite serializes concurrent writers on the same row, so two processes racing this
// call can never both see "unclaimed" and both win, even without an extra lock. Callers that first
// SELECT candidates and then call this (a classic read-then-write) should still serialize the pair
// with withMutationLock (see next.ts), matching the read-modify-write pattern every other mutating
// command in this file already follows — this function alone only guarantees the write itself is safe.
//
// FIX F5: `ctx` is required here ONLY for actor attribution on the resulting event row (via
// resolveActor(ctx)) -- it does NOT perform any scope/zone check. Scope (`lease:claim`) and zone
// checks happen one layer up, in src/commands/next.ts, inside the same withMutationLock section,
// immediately before this function is called.
// Phase 4 note: deliberately does NOT bump/check `version`. `claimed_by`/`claimed_until` are not
// part of TaskData/TaskRow/rowToTask, so they never round-trip through loadTask() -> updateTask()
// -- bumping version here would cause false VersionConflictError on an unrelated concurrent
// updateTask() write to the same row (that caller's `data.version` was read before this claim
// bumped it, even though nothing it's writing overlaps with the claim fields). claimTask() keeps
// its own existing CAS predicate on claimed_until instead. A future phase moves these fields to a
// dedicated leases table entirely (docs/architecture/agent-work-ledger-plan.md Section 9, phase 6).
export function claimTask(id: string, sessionId: string, until: string, now: string, ctx: RequestContext): boolean {
  const db = getDb();
  try {
    const tx = db.transaction((): boolean => {
      const info = db.query(
        `UPDATE tasks SET claimed_by=$claimed_by, claimed_until=$claimed_until
         WHERE id=$id AND (claimed_until IS NULL OR claimed_until<=$now)`
      ).run({ $claimed_by: sessionId, $claimed_until: until, $id: id, $now: now });
      const claimed = info.changes > 0;
      if (claimed) {
        insertEvent(db, "task.claim", id, { session_id: sessionId }, ctx);
        // The legacy claim lives on the task row and has no claim-generation column. Use the
        // just-written AUTOINCREMENT event row as its deterministic, DB-issued occurrence identity;
        // unlike `until`, it cannot repeat for a distinct claim occurrence.
        const { eventId } = db.query("SELECT last_insert_rowid() AS eventId").get() as { eventId: number };
        enqueueOutbox(db, {
          eventType: "task.claimed",
          aggregateType: "task",
          aggregateId: id,
          discriminator: `claim-event-${eventId}`,
          payload: { task_id: id, session_id: sessionId },
        });
      }
      return claimed;
    });
    return tx.immediate();
  } finally { db.close(); }
}

// FIX F6: returns null (never throws) when `taskId` doesn't exist, so next.ts's claim loop can
// treat a vanished/nonexistent candidate as a failed claim for that candidate and move on to the
// next one, matching the existing "0 rows updated = false" semantics rather than propagating an
// exception out of the claim loop.
export function taskZoneOrNull(db: Database, taskId: string): string | null {
  const row = db.query("SELECT zone FROM tasks WHERE id=?").get(resolveTaskId(db, taskId)) as { zone: string } | null;
  return row ? row.zone : null;
}

// Rechecks `ctx` against the task's CURRENT zone. A route authorizes before it reads the request
// body, so a concurrent `aiqa zone set` can move the task out of the principal's zones in between;
// every mutation calls this inside its own transaction (zone writers hold the same mutation lock).
// An absent ctx is a trusted local caller. A missing task is left to the caller's own not-found error.
export function requireCurrentTaskZone(db: Database, taskId: string, ctx?: RequestContext): void {
  if (!ctx) return;
  const zone = taskZoneOrNull(db, taskId);
  if (zone !== null) requireZone(ctx, zone);
}

// Phase 10 (commit 4): `aiqa zone set`'s dedicated write path. Deliberately NOT routed through
// updateTask/TaskData -- zone is not a TaskData field (see taskParams' comment for why: projecting
// it to markdown would let a hand-edited file escalate a task's zone) -- and deliberately NOT
// wrapped in assertValidKindAndStatus/assertTransition: this write only ever touches `zone`, never
// a task's kind or status, so those checks have nothing to validate here. A raw UPDATE + insertEvent
// inside their own transaction, the same shape as claimTask() just above.
//
// No projection rewrite after this write, matching claimTask's precedent immediately above (whose
// claimed_by/claimed_until also never reach the markdown projection): renderTaskMarkdown's record is
// built field-by-field from TaskData alone, so there is nothing for a projection rewrite to update
// here even if one were added -- it would just re-serialize the same unchanged TaskData fields.
//
// The caller (src/commands/zone.ts) is responsible for the requireZone checks on BOTH `fromZone`
// (the task's CURRENT zone) and `toZone` (the TARGET zone) before calling this -- this function
// itself performs only the ZONES membership check on the target, the same defense-in-depth every
// other zone-validating write path in this file applies.
export function setTaskZone(db: Database, id: string, toZone: string, ctx?: RequestContext): number {
  assertValidZone(id, toZone);
  const tx = db.transaction((): number => {
    const info = db.query(
      "UPDATE tasks SET zone=$zone, updated_at=$updated_at, version = version + 1 WHERE id=$id"
    ).run({ $zone: toZone, $updated_at: nowIso(), $id: id });
    if (info.changes === 0) throw new Error(`Task not found: ${id}`);
    insertEvent(db, "zone.set", id, { zone: toZone }, ctx);
    const row = db.query("SELECT version FROM tasks WHERE id=?").get(id) as { version: number };
    return row.version;
  });
  return tx.immediate();
}

// Filter type shared by the read paths that route through whereClause() (queryTasks,
// queryTasksWithBody via taskSummaries, ...). `excludeClosed` hides done+archived (the default-hide
// behind `aiqa list`'s default view); it is inert when an explicit status is given, matching the
// CLI contract that `--status done` keeps working without needing --all.
export type StoreReadFilters = { status?: string; project?: string; excludeClosed?: boolean; zones?: readonly string[] };

function whereClause(filters: StoreReadFilters): { sql: string; params: Record<string, string> } {
  const clauses: string[] = [];
  const params: Record<string, string> = {};
  if (filters.status) { clauses.push("status=$status"); params.$status = filters.status; }
  if (filters.project) { clauses.push("project=$project"); params.$project = filters.project; }
  // Inert alongside an explicit status filter: --status done must still return done tasks.
  if (filters.excludeClosed && !filters.status) {
    clauses.push("status NOT IN ($closedDone, $closedArchived)");
    params.$closedDone = CLOSED_STATUSES[0];
    params.$closedArchived = CLOSED_STATUSES[1];
  }
  // Zone visibility: the "*" wildcard sees everything; an empty list sees nothing.
  if (filters.zones && !filters.zones.includes("*")) {
    clauses.push(filters.zones.length === 0 ? "0=1" : `zone IN (${filters.zones.map((_, i) => `$zone${i}`).join(",")})`);
    filters.zones.forEach((z, i) => { params[`$zone${i}`] = z; });
  }
  return { sql: clauses.length ? ` WHERE ${clauses.join(" AND ")}` : "", params };
}

export function queryTasks(filters: StoreReadFilters = {}): TaskData[] {
  const db = getDb();
  try {
    const { sql, params } = whereClause(filters);
    const rows = db.query(`SELECT ${TASK_COLUMNS_NO_BODY} FROM tasks${sql}`).all(params) as TaskRow[];
    return sortTasksByPriority(rows.map(rowToTask));
  } finally { db.close(); }
}

// Cheap, no-body, no-join listing of every distinct project in the tasks table -- used by
// getBoard()'s project-filter dropdown, which must always see every project regardless of the
// current filter, unlike the (now-filtered) taskSummaries() call that builds the board columns.
export function distinctProjects(): string[] {
  const db = getDb();
  try {
    return (db.query("SELECT DISTINCT project FROM tasks ORDER BY project").all() as { project: string }[])
      .map((r) => r.project);
  } finally { db.close(); }
}

function sortedWithBody(rows: TaskRow[]): { data: TaskData; body: string }[] {
  const items = rows.map((r) => ({ data: rowToTask(r), body: r.body }));
  const byId = new Map(items.map((i) => [i.data.id, i]));
  return sortTasksByPriority(items.map((i) => i.data)).map((d) => byId.get(d.id)!);
}

export function queryTasksWithBody(filters: StoreReadFilters = {}): { data: TaskData; body: string }[] {
  const db = getDb();
  try {
    const { sql, params } = whereClause(filters);
    return sortedWithBody(db.query(`SELECT * FROM tasks${sql}`).all(params) as TaskRow[]);
  } finally { db.close(); }
}

// Bodies are unaffected by a reorder (only priority/updated_at change), so a single bulk SELECT
// up front — one query total, not one per task — is all that's needed to have every projection's
// content on hand. This replaces the old per-task loadTaskWith() re-read that ran once PER TASK
// after the bulk UPDATE committed: that re-read fetched back the very row this function had just
// written (priority/updated_at were already known from `ordered`, and body never changed), so it
// was pure redundant I/O with no correctness benefit. The whole operation is already serialized by
// the caller's mutation lock (see reorder.ts), so pre-fetching bodies ahead of the UPDATE
// transaction carries no additional cross-process race risk beyond what already existed.
export function reorderTasks(ordered: TaskData[]): void {
  const db = getDb();
  try {
    const updated_at = nowIso();
    const ids = ordered.map((t) => t.id);
    const placeholders = ids.map((_, i) => `$id${i}`).join(",");
    const bodyParams: Record<string, string> = {};
    ids.forEach((id, i) => { bodyParams[`$id${i}`] = id; });
    const bodyRows = ids.length
      ? (db.query(`SELECT id, body FROM tasks WHERE id IN (${placeholders})`).all(bodyParams) as { id: string; body: string }[])
      : [];
    const bodyById = new Map(bodyRows.map((r) => [r.id, r.body]));

    db.transaction(() => {
      for (const t of ordered) {
        // Bump-only (no CAS -- see phase 4 plan doc, Section 9: reorder has no single caller-supplied
        // "expected version" per task to check against).
        db.query("UPDATE tasks SET priority=$priority, updated_at=$updated_at, version = version + 1 WHERE id=$id")
          .run({ $priority: t.priority, $updated_at: updated_at, $id: t.id });
      }
      insertEvent(db, "reorder", null, { ids });
    })();

    for (const t of ordered) {
      const body = bodyById.get(t.id);
      if (body === undefined) throw new Error(`Task not found: ${t.id}`);
      const data: TaskData = { ...t, updated_at };
      exportProjectionOrWarn(t.id, () => writeTaskProjection(data, body));
    }
  } finally { db.close(); }
}

function loadTaskWith(db: Database, id: string): { data: TaskData; body: string } {
  const resolvedId = resolveTaskId(db, id);
  const row = db.query("SELECT * FROM tasks WHERE id=?").get(resolvedId) as TaskRow | null;
  if (!row) throw new Error(`Task not found: ${id}`);
  return { data: rowToTask(row), body: row.body };
}

// Sets (or, with parentId null, clears) childId's parent_id. When parentId is non-null, the
// assignment is validated against the FULL current task set (via the one shared hierarchy.ts
// validator) inside the same transaction as the write, so a concurrent write can't slip an invalid
// hierarchy edge past the check. On success the row is updated, an event logged, and the child's
// projection re-exported (parent_id/role round-trip through renderTaskMarkdown).
export function setParent(childId: string, parentId: string | null, ctx?: RequestContext): void {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      if (ctx) {
        const child = db.query("SELECT zone, parent_id FROM tasks WHERE id=?").get(childId) as { zone: string; parent_id: string | null } | null;
        if (child) {
          requireZone(ctx, child.zone);
          const previousZone = child.parent_id ? taskZoneOrNull(db, child.parent_id) : null;
          if (previousZone !== null) requireZone(ctx, previousZone);
        }
        const parentZone = parentId ? taskZoneOrNull(db, parentId) : null;
        if (parentZone !== null) requireZone(ctx, parentZone);
      }
      if (parentId !== null) {
        const refs = db.query("SELECT id, role, parent_id FROM tasks").all() as HierarchyTaskRef[];
        validateParentAssignment(childId, parentId, refs);
        assertParentNotDone(db, parentId);
      }
      // Bump-only (no CAS -- out of scope for phase 4, see plan doc Section 9).
      const info = db.query("UPDATE tasks SET parent_id=$parent_id, updated_at=$updated_at, version = version + 1 WHERE id=$id")
        .run({ $parent_id: parentId, $updated_at: nowIso(), $id: childId });
      if (info.changes === 0) throw new Error(`Task not found: ${childId}`);
      insertEvent(db, "set_parent", childId, { parent_id: parentId }, ctx);
    });
    tx.immediate();
    const { data, body } = loadTaskWith(db, childId);
    exportProjectionOrWarn(childId, () => writeTaskProjection(data, body));
  } finally {
    db.close();
  }
}

// Same write as setParent(childId, null) minus the (moot, since parentId is null) validation call.
export function clearParent(childId: string, ctx?: RequestContext): void {
  setParent(childId, null, ctx);
}

export function queryChildren(parentId: string): TaskData[] {
  const db = getDb();
  try {
    const rows = db.query(`SELECT ${TASK_COLUMNS_NO_BODY} FROM tasks WHERE parent_id=?`).all(parentId) as TaskRow[];
    return sortTasksByPriority(rows.map(rowToTask));
  } finally {
    db.close();
  }
}

// Body-bearing variant of queryChildren, for the two call sites (api.ts's getTask, show.ts's
// loadShowResult) that need each child's title (parsed from its body's `# <title>` line) without
// falling back to a per-child loadTask() round trip. Mirrors queryTasksWithBody's shape/sort
// precedent -- one bulk SELECT * (body needed here), sorted the same way queryChildren sorts.
export function queryChildrenWithBody(parentId: string): { data: TaskData; body: string }[] {
  const db = getDb();
  try {
    return sortedWithBody(db.query("SELECT * FROM tasks WHERE parent_id=?").all(parentId) as TaskRow[]);
  } finally {
    db.close();
  }
}

// Single aggregate query (COUNT + SUM over a CASE), not N+1 — done is defined as status='done'.
export function childProgress(parentId: string): { done: number; total: number } {
  const db = getDb();
  try {
    const row = db.query(
      `SELECT COUNT(*) AS total, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
       FROM tasks WHERE parent_id=?`
    ).get(parentId) as { total: number; done: number | null };
    return { done: row.done ?? 0, total: row.total ?? 0 };
  } finally {
    db.close();
  }
}

// task_dependencies is a many-to-many depends-on/blocks graph, deliberately separate from the
// parent_id hierarchy above (see dependencies.ts). taskId depends_on dependsOnId means dependsOnId
// must reach 'done' before taskId is considered unblocked.
export type DependencyStatus = { id: string; title: string; status: string };

// Adds "taskId depends on dependsOnId", rejecting self-dependency, dependencies on a non-existent
// task, and (via the shared dependencies.ts graph check) any edge that would close a cycle. The
// full current edge set is read and validated inside the same transaction as the insert, so a
// concurrent writer can't slip a cycle-forming edge past the check (mirrors setParent's approach
// to hierarchy validation). INSERT OR IGNORE makes re-adding an already-present edge a no-op
// rather than a duplicate-key error.
export function addDependency(taskId: string, dependsOnId: string): void {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      if (taskId === dependsOnId) throw new Error(`Task ${taskId} cannot depend on itself`);
      if (!(db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId) != null)) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (!(db.query("SELECT 1 FROM tasks WHERE id=?").get(dependsOnId) != null)) {
        throw new Error(`Task not found: ${dependsOnId}`);
      }
      const rows = db.query("SELECT task_id, depends_on_id FROM task_dependencies").all() as
        { task_id: string; depends_on_id: string }[];
      const edges: DependencyEdge[] = rows.map((r) => ({ taskId: r.task_id, dependsOnId: r.depends_on_id }));
      if (wouldCreateCycle(taskId, dependsOnId, edges)) {
        throw new Error(`Cannot add dependency: ${taskId} -> ${dependsOnId} would create a cycle`);
      }
      db.query(
        "INSERT OR IGNORE INTO task_dependencies (task_id, depends_on_id, created_at) VALUES ($task_id,$depends_on_id,$created_at)"
      ).run({ $task_id: taskId, $depends_on_id: dependsOnId, $created_at: nowIso() });
      insertEvent(db, "depends_add", taskId, { depends_on_id: dependsOnId });
    });
    tx();
  } finally {
    db.close();
  }
}

// Removes "taskId depends on dependsOnId" if present; a no-op (still logs the event) if the edge
// didn't exist, matching clearParent's tolerant style for an already-absent link.
export function removeDependency(taskId: string, dependsOnId: string): void {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      const info = db.query(
        "DELETE FROM task_dependencies WHERE task_id=$task_id AND depends_on_id=$depends_on_id"
      ).run({ $task_id: taskId, $depends_on_id: dependsOnId });
      insertEvent(db, "depends_remove", taskId, { depends_on_id: dependsOnId, removed: info.changes > 0 });
    });
    tx();
  } finally {
    db.close();
  }
}

// Every task taskId depends on, regardless of whether that dependency is satisfied yet — used by
// blockingDependencies below and by show.ts to render the full "Depends on" list.
export function dependenciesOf(taskId: string): DependencyStatus[] {
  const db = getDb();
  try {
    const rows = db.query(
      `SELECT t.id AS id, t.body AS body, t.status AS status
       FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_id
       WHERE d.task_id = ?`
    ).all(taskId) as { id: string; body: string; status: string }[];
    return rows.map((r) => ({ id: r.id, title: titleOf(r.body), status: r.status }));
  } finally {
    db.close();
  }
}

// The tasks that depend on taskId (i.e. the tasks taskId blocks) — the reverse direction of
// dependenciesOf, used by show.ts to render a "Blocks" section.
export function dependentsOf(taskId: string): DependencyStatus[] {
  const db = getDb();
  try {
    const rows = db.query(
      `SELECT t.id AS id, t.body AS body, t.status AS status
       FROM task_dependencies d JOIN tasks t ON t.id = d.task_id
       WHERE d.depends_on_id = ?`
    ).all(taskId) as { id: string; body: string; status: string }[];
    return rows.map((r) => ({ id: r.id, title: titleOf(r.body), status: r.status }));
  } finally {
    db.close();
  }
}

// Dependencies of taskId that haven't reached 'done' yet — these are what keep taskId blocked.
// An empty array means taskId is unblocked (or has no dependencies at all).
export function blockingDependencies(taskId: string): DependencyStatus[] {
  return dependenciesOf(taskId).filter((d) => d.status !== "done");
}

// task_related is a symmetric "related-to" link (FEAT-08 / QA-0060), deliberately separate from
// both the parent_id hierarchy (a strict tree) and task_dependencies (a directed, cycle-checked
// blocking graph) above: two tasks can simply be related with no ordering or blocking semantics at
// all. Stored as a single row per pair using a canonical (lower id, higher id) ordering so the
// relation only ever needs one row regardless of which id the caller names first — relatedOf()
// below reads whichever column isn't the id being queried, so the write direction never matters.
export type RelatedTaskSummary = { id: string; title: string; status: string };

// Records "taskId is related to otherId" (and vice versa, since the relation is symmetric).
// Rejects self-relation and a reference to a non-existent task, mirroring addDependency's guard
// style. INSERT OR IGNORE makes re-adding an already-present pair a no-op rather than a
// duplicate-key error, matching addDependency's tolerant re-add behavior.
export function addRelated(taskId: string, otherId: string): void {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      if (taskId === otherId) throw new Error(`Task ${taskId} cannot be related to itself`);
      if (!(db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId) != null)) {
        throw new Error(`Task not found: ${taskId}`);
      }
      if (!(db.query("SELECT 1 FROM tasks WHERE id=?").get(otherId) != null)) {
        throw new Error(`Task not found: ${otherId}`);
      }
      const [a, b] = taskId < otherId ? [taskId, otherId] : [otherId, taskId];
      db.query(
        "INSERT OR IGNORE INTO task_related (task_id, related_id, created_at) VALUES ($task_id,$related_id,$created_at)"
      ).run({ $task_id: a, $related_id: b, $created_at: nowIso() });
      insertEvent(db, "related_add", taskId, { related_id: otherId });
    });
    tx();
  } finally {
    db.close();
  }
}

// Every task related to taskId, regardless of which side of the (task_id, related_id) pair it was
// originally stored on — used by show.ts to render a "Related" section.
export function relatedOf(taskId: string): RelatedTaskSummary[] {
  const db = getDb();
  try {
    const rows = db.query(
      `SELECT t.id AS id, t.body AS body, t.status AS status
       FROM task_related r
       JOIN tasks t ON t.id = (CASE WHEN r.task_id = $id THEN r.related_id ELSE r.task_id END)
       WHERE r.task_id = $id OR r.related_id = $id`
    ).all({ $id: taskId }) as { id: string; body: string; status: string }[];
    return rows.map((r) => ({ id: r.id, title: titleOf(r.body), status: r.status }));
  } finally {
    db.close();
  }
}

// FEAT-08 (QA-0060) / AIQA-0135 matcher v2: lightweight duplicate/related-task hint for `aiqa new`.
// v1 (through AIQA-0133) gathered evidence by running one searchTasks() LIKE query per candidate
// word over raw bodies; v2 replaces that mechanism (the ranking CONTRACT it produced stays) with an
// in-process comparison:
//  1. the candidate set (the project's open tasks, or a caller-supplied corpus, e.g. the
//     closed-inclusive corpus used by `aiqa dup-report --escape-rate`) is loaded exactly ONCE
//     (queryTasksWithBody pattern) — no per-word SQLite scans;
//  2. each side is reduced to title + REAL description text (the body's "## Context" section — the
//     template sections, comments and History are excluded, reusing sections.ts's parser, so
//     template words can no longer leak in via bodies);
//  3. both sides are Unicode-folded (toLowerCase, full Unicode) and tokenized with WORD_RE
//     (AIQA-0134: prüfen/Überprüfung tokenize and fold as whole words, so a stored capital-umlaut
//     title matches a folded query);
//  4. shared tokens are weighted by IDF over the corpus, idf = 1 + log((N+1)/(df+1)) — a token
//     appearing in every open task carries almost no evidence (this generalizes v1's hard
//     GENERIC_WORD_HIT_LIMIT gate, which is KEPT only as a documented safety net below);
//  5. title tokens weigh 3x (TITLE_WORD_WEIGHT, carried over from v1), and the score is
//     normalized by the LOWER of the two sides' total token weight (min-side overlap
//     normalization): a long boilerplate-heavy description can no longer auto-win by sheer token
//     count, and a candidate covering most of its own small vocabulary in common with the query
//     still scores meaningfully.
// What is deliberately KEPT from v1 (the tested contract): significant-word stopwords (template
// headers, bare years/digits, the project name's tokens), the >=2-shared-significant-words entry
// threshold, the title-driven ranking class (title-shared candidates rank ahead of ANY
// description-only one), the 5-result cap, and the output shape {id,title,status,sharedWords,score}.
const SIGNIFICANT_WORD_STOPWORDS = new Set([
  "this", "that", "these", "those", "with", "from", "into", "when", "should", "would", "could",
  "which", "there", "their", "about", "after", "before", "because", "being", "have", "has", "had",
  "does", "doing", "will", "were", "been", "also", "only", "just", "than", "then", "them", "they",
  "some", "such", "more", "most", "over", "under", "between", "during", "without", "within",
  "while", "where", "what", "need", "needs", "task", "user", "users",
  // Task-body template section headers/labels (AIQA-0133): these appear in EVERY ticket via
  // buildTaskBody, so counting them made every ticket in a project look like a duplicate.
  "description", "context", "regression", "evidence", "comments", "comment", "acceptance",
  "criteria", "implementation", "notes", "status", "unknown", "manual", "test", "testplan",
  "plan", "history", "related", "links", "attempts", "verification", "results", "result",
  "overview", "summary", "details",
]);

// Documented SAFETY NET (AIQA-0135): the IDF weighting above already demotes corpus-wide
// vocabulary, but at very small corpus sizes the IDF curve is too flat to demote a word on its
// own. A token found in this many distinct corpus documents is still treated as project
// furniture and carries no evidence at all. Note (Muse P3-6): the gate can only fire for
// df >= 5, i.e. N >= 5 — below that, small-corpus discrimination rests on IDF alone (flat at
// 1.0 vs ~2.4, deliberately accepted); at realistic scale (>20 open tasks) the gate is
// almost never the binding constraint anyway — IDF is.
const GENERIC_WORD_HIT_LIMIT = 5;

// Title-shared tokens weigh 3x (carried over from v1 / AIQA-0133).
const TITLE_WORD_WEIGHT = 3;

// The project name's TOKENS are stopwords (Oracle finding 4): a compound project name
// ("alpha_beta", "avaReporting") would otherwise count its fragments as duplicate evidence, and
// the project column is part of every candidate. Exported so dup-report's escape-rate scoring
// uses the SAME stopword set as the intake matcher instead of an inconsistent empty one (Muse P2-4,
// round 1: a project literally named "snapshot" inflated escape scores).
export function projectStopwords(project: string | undefined): Set<string> {
  return new Set(project ? (project.toLowerCase().match(WORD_RE) ?? []) : []);
}

export type SimilarTaskMatch = { id: string; title: string; status: string; sharedWords: string[]; score: number };

// Which tokens matched in which field — surfaced by `aiqa similar --json` (AIQA-0136) as
// matchedEvidence. Only tokens the candidate actually carries in that field are listed.
export type FieldEvidence = { title: string[]; description: string[] };

export type DetailedSimilarMatch = SimilarTaskMatch & {
  titleDriven: boolean;
  evidence: FieldEvidence;
};

export type MatchCandidate = { id: string; title: string; description: string; status: string };

function significantWords(text: string, extraStopwords: ReadonlySet<string> = new Set()): string[] {
  const words = text.toLowerCase().match(WORD_RE) ?? [];
  const filtered = words.filter((w) => {
    if (w.length < 4) return false;
    // Bare years/dates (AIQA-0133): pure digits ("2026", "12") collapse all real-world tickets
    // filed in the same year onto each other.
    if (/^(19|20)\d{2}$/.test(w) || /^\d+$/.test(w)) return false;
    return !SIGNIFICANT_WORD_STOPWORDS.has(w) && !extraStopwords.has(w);
  });
  return Array.from(new Set(filtered));
}

// Unicode-aware tokenizer (Muse P2): significantWords must treat prüfen/maß/activité as single
// words, not as pr/fen fragments that the length rule then silently drops — a German duplicate pair
// sharing only umlaut words used to produce zero evidence. \p{L}\p{N} covers letters+digits incl.
// non-ASCII; toLowerCase() happens before matching.
const WORD_RE = /[\p{L}\p{N}]+/gu;

// Scores `title`/`description` against an ALREADY-PREPARED corpus (both sides folded + tokenized).
// Split from findSimilarOpenTasks so other callers (dup-report's escape-rate scoring over a closed
// corpus) reuse the exact same math instead of re-deriving it.
export function findSimilarAmong(
  title: string,
  description: string,
  corpus: MatchCandidate[],
  opts: { excludeId?: string; limit?: number; extraStopwords?: ReadonlySet<string> } = {}
): DetailedSimilarMatch[] {
  const extraStop = opts.extraStopwords ?? new Set<string>();
  const qTitle = significantWords(title, extraStop);
  const qDesc = significantWords(description, extraStop).filter((w) => !qTitle.includes(w));
  if (qTitle.length + qDesc.length === 0) return [];
  // Documented safety net #2 (AIQA-0133 retained): require at least two distinct shared
  // significant words (or every query word, when fewer than two exist) before a candidate can be
  // reported at all — IDF alone would let one moderately-rare shared word manufacture a match.
  const threshold = Math.min(2, qTitle.length + qDesc.length);

  // IDF over the corpus (documented formula): idf = 1 + log((N+1)/(df+1)). A token in EVERY
  // document gets idf ~ 1 (no evidence); a token in none gets 1 + log(N+1) (full evidence). df
  // counts a document once per token whether the token appears in its title or description.
  // Oracle F3 (round-1 v4 cluster): excludeId must drop the task from the corpus BEFORE the
  // document-frequency table and the generic-word gate are computed — MCP's post-creation
  // possibleDuplicates passes the freshly created task's id, and letting its tokens inflate df
  // could push distinctive vocabulary past GENERIC_WORD_HIT_LIMIT (4→5 boundary) and suppress
  // the very duplicates the enrichment exists to report.
  const scoredCorpus = opts.excludeId !== undefined ? corpus.filter((c) => c.id !== opts.excludeId) : corpus;
  const n = scoredCorpus.length;
  const df = new Map<string, number>();
  const corpusTokens = scoredCorpus.map((c) => {
    const title = significantWords(c.title, extraStop);
    const description = significantWords(c.description, extraStop).filter((w) => !title.includes(w));
    for (const w of new Set([...title, ...description])) df.set(w, (df.get(w) ?? 0) + 1);
    return { ...c, titleTokens: new Set(title), descTokens: new Set(description), union: new Set([...title, ...description]) };
  });
  const idf = (w: string): number => 1 + Math.log((n + 1) / ((df.get(w) ?? 0) + 1));

  // Generic-word safety net (see GENERIC_WORD_HIT_LIMIT above): drop extremely common tokens from
  // BOTH the query side and the evidence before scoring.
  const generic = new Set([...new Set([...qTitle, ...qDesc])].filter((w) => (df.get(w) ?? 0) >= GENERIC_WORD_HIT_LIMIT));
  const qTitleLive = qTitle.filter((w) => !generic.has(w));
  const qDescLive = qDesc.filter((w) => !generic.has(w));
  const qWeight = (tokens: string[], weight: number): number => tokens.reduce((sum, w) => sum + idf(w) * weight, 0);
  const qTitleWeight = qWeight(qTitleLive, TITLE_WORD_WEIGHT);
  const qDescWeight = qWeight(qDescLive, 1);
  if (qTitleWeight + qDescWeight === 0) return [];

  const scored: DetailedSimilarMatch[] = [];
  for (const cand of corpusTokens) {
    if (opts.excludeId && cand.id === opts.excludeId) continue;
    const sharedAll = [...qTitleLive, ...qDescLive].filter((w) => cand.union.has(w));
    if (sharedAll.length < threshold) continue;
    // Per-token evidence: title-token matches weigh 3x; idf weights the evidence by scarcity.
    const evidenceSum = sharedAll.reduce((sum, w) => {
      const inTitle = cand.titleTokens.has(w);
      return sum + idf(w) * (inTitle ? TITLE_WORD_WEIGHT : 1);
    }, 0);
    // Candidate-side total weight (its own token set, same field weighting) bounds the score:
    // dividing by min(query, candidate) total weight is the min-side overlap normalization that
    // keeps a long boilerplate-heavy description from winning on token count alone.
    const candWeight =
      qWeight([...cand.titleTokens].filter((w) => !generic.has(w)), TITLE_WORD_WEIGHT) +
      qWeight([...cand.descTokens].filter((w) => !generic.has(w)), 1);
    const denominator = Math.min(qTitleWeight + qDescWeight, candWeight);
    if (denominator <= 0) continue;
    const titleShared = sharedAll.filter((w) => qTitle.includes(w) && cand.titleTokens.has(w));
    // Muse P1-1 (round 1): the evidence sum counts candidate-side 3x title weights while the
    // denominator can be the smaller query-side weight — a query's rare description words fully
    // covered by a candidate's title measured as score >100, breaking the documented 0-100 scale
    // (and inflating escape-rate pairs past ESCAPE_MIN_SCORE). The score is a bucketed hint, so
    // cap at 100.
    scored.push({
      id: cand.id,
      title: cand.title,
      status: cand.status,
      sharedWords: sharedAll.sort(),
      score: Math.min(100, Math.round((100 * evidenceSum) / denominator)),
      titleDriven: titleShared.length > 0,
      evidence: {
        title: sharedAll.filter((w) => cand.titleTokens.has(w)),
        description: sharedAll.filter((w) => cand.descTokens.has(w)),
      },
    });
  }
  // Oracle finding 3 (carried over from v1): title-driven candidates rank in a class of their own,
  // ahead of ANY description-only candidate; within a class, score desc, then id asc for
  // determinism.
  scored.sort(
    (a, b) => (Number(b.titleDriven) - Number(a.titleDriven)) || (b.score - a.score) || a.id.localeCompare(b.id)
  );
  return scored.slice(0, opts.limit ?? 5);
}

export function findSimilarOpenTasksDetailed(
  title: string,
  description: string,
  opts: { project?: string; excludeId?: string; includeClosed?: boolean; limit?: number; zones?: readonly string[] } = {}
): DetailedSimilarMatch[] {
  const extraStop = projectStopwords(opts.project);
  // One full load of the candidate set (queryTasksWithBody pattern) — the v1 per-word
  // searchTasks/LIKE loop over raw bodies is gone. includeClosed (AIQA-0138's escape-rate mode)
  // keeps the default closed-hide off for closed-inclusive scoring.
  const items = queryTasksWithBody({
    ...(opts.project ? { project: opts.project } : {}),
    ...(opts.includeClosed ? {} : { excludeClosed: true }),
    ...(opts.zones ? { zones: opts.zones } : {}),
  });
  const corpus: MatchCandidate[] = items.map(({ data, body }) => {
    // Real description text only: the body's "## Context" section — never the template sections,
    // comments, or History.
    const descriptionLines = extractSection(body, "## Context");
    return {
      id: data.id,
      title: titleOf(body),
      description: (descriptionLines ?? []).join("\n"),
      status: data.status,
    };
  });
  return findSimilarAmong(title, description, corpus, { excludeId: opts.excludeId, limit: opts.limit, extraStopwords: extraStop });
}

export function findSimilarOpenTasks(
  title: string,
  description: string,
  opts: { project?: string; excludeId?: string } = {}
): SimilarTaskMatch[] {
  return findSimilarOpenTasksDetailed(title, description, opts).map(
    ({ id, title: t, status, sharedWords, score }) => ({ id, title: t, status, sharedWords, score })
  );
}

export function isBlocked(taskId: string): boolean {
  return blockingDependencies(taskId).length > 0;
}

export function regressionCountForTask(id: string): number {
  const db = getDb();
  try {
    const { c } = db.query("SELECT COUNT(*) AS c FROM regressions WHERE task_id=?").get(id) as { c: number };
    return c;
  } finally { db.close(); }
}

export function listRegressions(taskId?: string): { id: string; taskId: string; title: string }[] {
  const db = getDb();
  try {
    const where = taskId === undefined ? "" : " WHERE task_id = ?";
    const params = taskId === undefined ? [] : [taskId];
    const rows = db.query(`SELECT id, task_id, title FROM regressions${where} ORDER BY id`).all(...params) as { id: string; task_id: string; title: string }[];
    return rows.map((r) => ({ id: r.id, taskId: r.task_id, title: r.title || "(untitled)" }));
  } finally { db.close(); }
}

export function createRegression(
  taskId: string,
  fields: { mode: string; command: string; expected: string; title: string; created_at: string },
  promoteStatus: string | null,
  ctx?: RequestContext
): string {
  const redactedMode = redactString(fields.mode);
  const redactedCommand = redactString(fields.command);
  const redactedExpected = redactString(fields.expected);
  const redactedTitle = redactString(fields.title);
  const redactedBody = `# ${redactedTitle}\n`;
  const db = getDb();
  try {
    const id = allocateWithRetry(db, (): string => {
      requireCurrentTaskZone(db, taskId, ctx);
      // Durable counter (db.ts's id_counters, migration 008): deleteTaskRows empties
      // `regressions` for a deleted task, so MAX(seq) over the live table alone would re-mint a
      // deleted task's REG id -- overwriting a DIFFERENT task's regressions/<id>.md with this
      // one's content (evidence loss, not just a collision). The counter never re-derives from
      // the live table once seeded.
      const seq = nextSeq(db, "REG", () => seedRegressionCounter(db));
      const newId = `REG-${String(seq).padStart(4, "0")}`;
      db.query(`INSERT INTO regressions (id,seq,task_id,mode,command,expected,title,body,created_at)
        VALUES ($id,$seq,$task_id,$mode,$command,$expected,$title,$body,$created_at)`).run({
        $id: newId, $seq: seq, $task_id: taskId, $mode: redactedMode, $command: redactedCommand,
        $expected: redactedExpected, $title: redactedTitle, $body: redactedBody, $created_at: fields.created_at,
      });
      if (promoteStatus) {
        // Phase 10 (commit 3): this promote is the SECOND (and last) raw status write outside
        // updateTask() -- it needs its own explicit transition assert, run inside this SAME
        // allocateWithRetry transaction, immediately before the raw UPDATE below. The real promote
        // this branch performs is needs_regression -> ready_for_final_review, a plain forward edge
        // in the `development` pipeline -- this assert exists to catch any FUTURE caller of this
        // function that passes a promoteStatus the task's current status/kind can't legally reach,
        // not to change today's one real caller's behavior.
        const taskRow = db.query("SELECT type, status FROM tasks WHERE id=?").get(taskId) as
          { type: string; status: string } | null;
        if (!taskRow) throw new Error(`Task not found: ${taskId}`);
        assertTransition(taskId, taskRow.type, workflowFor(taskRow.type), taskRow.status, promoteStatus);
        // Bump-only (no CAS -- out of scope for phase 4, see plan doc Section 9).
        db.query("UPDATE tasks SET status=$status, updated_at=$updated_at, version = version + 1 WHERE id=$id")
          .run({ $status: promoteStatus, $updated_at: nowIso(), $id: taskId });
      }
      insertEvent(db, "regression_add", taskId, { reg_id: newId, promoted: promoteStatus }, ctx);
      return newId;
    });
    exportProjectionOrWarn(id, () => {
      fs.mkdirSync(regressionsDir(), { recursive: true });
      fs.writeFileSync(path.join(regressionsDir(), `${id}.md`), serializeFrontmatter(
        { id, task_id: taskId, mode: redactedMode, command: redactedCommand, expected: redactedExpected, created_at: fields.created_at },
        redactedBody
      ));
      if (promoteStatus) { const t = loadTaskWith(db, taskId); writeTaskProjection(t.data, t.body); }
    });
    return id;
  } finally { db.close(); }
}

export type VerificationRunRecord = {
  id: string;
  taskId: string;
  command: string;
  exitCode: number;
  output: string;
  commitHash: string;
  createdAt: string;
  // Actor/session id (QA-0059) that ran this verification, resolved automatically from the
  // environment by resolveActor() -- not a caller-supplied field, so runVerify (src/commands/verify.ts)
  // needed no changes to start populating it. Null for runs recorded before this column existed, or
  // recorded with no AIQA_ACTOR/AIQA_SESSION_ID set.
  actor: string | null;
  trusted: boolean;
};

// Recorded evidence that a real command was executed against a task, distinct from the PNG
// evidence attachments (core/evidence.ts): this is a `verification_runs` DB row (id, exit code,
// truncated output, commit hash, timestamp), not a file on disk. There is no markdown projection
// for it (unlike regressions/tasks) -- `aiqa show <id>` reads it straight out of the DB, so a
// verification run is exactly as durable as any other row in aiqa.sqlite and rides along with the
// rest of the DB in the git audit log via `aiqa db doctor` / normal snapshotting.
export function createVerificationRun(
  taskId: string,
  fields: { command: string; exitCode: number; output: string; commitHash: string; created_at: string; trusted?: boolean },
  ctx?: RequestContext
): VerificationRunRecord {
  const db = getDb();
  const command = redactString(fields.command);
  const output = redactString(fields.output);
  try {
    if (!db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const id = allocateWithRetry(db, (): { id: string; actor: string | null } => {
      requireCurrentTaskZone(db, taskId, ctx);
      // Durable counter (db.ts's id_counters, migration 008): same reuse hazard as REG above --
      // deleteTaskRows empties `verification_runs` for a deleted task.
      const seq = nextSeq(db, "VR", () => seedVerificationRunCounter(db));
      const newId = `VR-${String(seq).padStart(4, "0")}`;
      const actor = redactString(resolveActor(ctx) ?? "") || null;
      db.query(
        `INSERT INTO verification_runs (id,seq,task_id,command,exit_code,output,commit_hash,created_at,actor)
         VALUES ($id,$seq,$task_id,$command,$exit_code,$output,$commit_hash,$created_at,$actor)`
      ).run({
        $id: newId, $seq: seq, $task_id: taskId, $command: command, $exit_code: fields.exitCode,
        $output: output, $commit_hash: fields.commitHash, $created_at: fields.created_at, $actor: actor,
      });
      if (fields.trusted === true) db.query("INSERT INTO trusted_verification_runs (verification_id) VALUES (?)").run(newId);
      insertEvent(db, "verify", taskId, {
        vr_id: newId, exit_code: fields.exitCode, commit: fields.commitHash,
      }, ctx);
      return { id: newId, actor };
    });
    return {
      id: id.id, taskId, command, exitCode: fields.exitCode, output,
      commitHash: fields.commitHash, createdAt: fields.created_at, actor: id.actor, trusted: fields.trusted === true,
    };
  } finally {
    db.close();
  }
}

// QA-0056 fix: `runVerify` (src/commands/verify.ts) necessarily captures its commit hash BEFORE
// the CLI's own `commitOrWarn` bookkeeping commit fires (src/cli.ts's verify handler persists the
// run, then commits) -- so the hash recorded at insert time is always one commit stale the instant
// auto-commit is on, even though nothing about the *evidence itself* is stale (that bookkeeping
// commit doesn't touch the code the run exercised at all). The CLI corrects this after the fact:
// once `commitOrWarn` has fired, it re-reads HEAD and calls this to overwrite the stored hash with
// the commit that actually recorded the run, so `commitHash` always means "the commit current as
// of when this evidence was persisted", not "the commit current a few milliseconds before". No
// corresponding git commit is needed for this correction: it's a plain DB update, healed into the
// exported projections the next time any command calls autoCommit (see autoCommit's "re-export ALL
// projections first" comment in src/core/git.ts), exactly like any other DB-ahead-of-projection gap
// this codebase already tolerates between a write and its audit commit.
export function updateVerificationRunCommitHash(id: string, commitHash: string): void {
  const db = getDb();
  try {
    db.query("UPDATE verification_runs SET commit_hash=$commit_hash WHERE id=$id").run({
      $commit_hash: commitHash,
      $id: id,
    });
  } finally {
    db.close();
  }
}

// Stale-evidence detection (QA-0056): a verification run is stale as soon as the commit it was
// recorded against is no longer the repo's current HEAD -- i.e. ANY new commit has landed on top
// of it since, whether that's an ordinary fast-forward commit or history being rewritten out from
// under it (a rebase, an amend, a force-push). Either way the code HEAD points at now isn't
// exactly what was exercised, so the recorded pass/fail can't be trusted at face value anymore.
// Delegates the actual comparison to isCurrentHead (src/core/git.ts) rather than reimplementing
// it, so this and any future caller (aiqa show, aiqa done) always agree on what "still current"
// means. A run with no commit hash (recorded with no git repo present) is never flagged:
// isCurrentHead already treats "" as trivially current, since there's no commit to compare in the
// first place.
export function isVerificationRunStale(run: VerificationRunRecord, resolvedHead?: string | null, task?: TaskData): boolean {
  if (task && isLegacyStoreHash(task, run.commitHash)) return !isCurrentHead(run.commitHash, resolveHeadOnce());
  return !isCurrentHead(run.commitHash, resolvedHead);
}

export function listVerificationRuns(taskId: string): VerificationRunRecord[] {
  const db = getDb();
  try {
    const rows = db
      .query(
        "SELECT v.id, v.task_id, v.command, v.exit_code, v.output, v.commit_hash, v.created_at, v.actor, EXISTS (SELECT 1 FROM trusted_verification_runs t WHERE t.verification_id = v.id) AS trusted FROM verification_runs v WHERE v.task_id=? ORDER BY v.seq"
      )
      .all(taskId) as {
      id: string; task_id: string; command: string; exit_code: number; output: string;
      commit_hash: string; created_at: string; actor: string | null; trusted: number;
    }[];
    return rows.map((r) => ({
      id: r.id, taskId: r.task_id, command: r.command, exitCode: r.exit_code, output: r.output,
      commitHash: r.commit_hash, createdAt: r.created_at, actor: r.actor, trusted: r.trusted === 1,
    }));
  } finally {
    db.close();
  }
}

// Implementation-attempt ledger (FEAT-11, QA-0063): the real failure mode this closes is an
// automated pipeline (or a fresh agent picking up a previously-worked task cold) retrying the exact
// same broken approach because nothing recorded that a prior attempt already happened and why it
// didn't stick. Rather than adding a brand-new `aiqa attempt start/end` command surface, this rides
// entirely inside updateTask's existing status-transition write path: every status change any
// command already makes (`aiqa move`, `aiqa done`, `aiqa fail`, ...) passes through updateTask, so
// hooking attempt bookkeeping there means every existing "move a task into/out of in_progress" call
// site starts recording attempts for free, with zero changes needed to move.ts/done.ts/fail.ts/cli.ts
// or any other command module. An "attempt" is defined as one contiguous stretch of `in_progress`:
// entering it opens a new row, leaving it closes the currently-open one. `succeeded` vs `abandoned`
// is inferred from the destination status (forward into review/regression/done vs. back
// out to backlog/blocked/manual_test_failed/archived/etc.); `superseded` is reserved for the
// narrow safety-net case where a new attempt starts while an old one was somehow left open (an
// invariant this logic otherwise maintains, but crashes/manual DB edits could violate) — a stale
// open attempt is closed as `superseded` immediately before the new one opens, so at most one
// attempt is ever open per task.
export type AttemptOutcome = "succeeded" | "abandoned" | "superseded";

export type AttemptRecord = {
  id: string;
  taskId: string;
  actor: string | null;
  startCommit: string;
  endCommit: string | null;
  outcome: AttemptOutcome | null;
  summary: string | null;
  startedAt: string;
  endedAt: string | null;
};

type AttemptRow = {
  id: string; task_id: string; actor: string | null; start_commit: string; end_commit: string | null;
  outcome: string | null; summary: string | null; started_at: string; ended_at: string | null;
};

function rowToAttempt(row: AttemptRow): AttemptRecord {
  return {
    id: row.id, taskId: row.task_id, actor: row.actor, startCommit: row.start_commit,
    endCommit: row.end_commit, outcome: row.outcome as AttemptOutcome | null, summary: row.summary,
    startedAt: row.started_at, endedAt: row.ended_at,
  };
}

// Destination statuses that count as this attempt's implementation work having actually landed
// somewhere useful (handed off to test/regression/review, or straight to done) rather than being
// pulled back out of active work. Anything else STATUSES contains (backlog, ready_for_ai,
// manual_test_failed, blocked, archived, or plain in_progress-to-in_progress no-ops which never
// reach this check) is treated as `abandoned`.
const ATTEMPT_FORWARD_STATUSES = new Set(["ready_for_manual_test", "needs_regression", "ready_for_final_review", "done"]);

// Same repo-resolution precedence computeScopeCheck/checkRepoBinding already use (task's own
// `repo` field, falling back to its project profile's repo) so "what commit is this" answers the
// same question the same way everywhere in this file, rather than introducing a second notion of
// "the task's repo" that could silently disagree with the existing one.
function resolveCurrentCommit(data: TaskData): string {
  const root = resolveTaskRepoRoot(data);
  if (!root) return "";
  try {
    return runGitAt(root, ["rev-parse", "HEAD"]).trim();
  } catch {
    return "";
  }
}

function buildAttemptSummary(command: string, detail: Record<string, unknown>, from: string, to: string): string {
  const base = `${command}: ${from} -> ${to}`;
  const note = typeof detail?.note === "string" ? detail.note : undefined;
  return redactString(note ? `${base} (${note})` : base);
}

function openAttemptRow(db: Database, taskId: string, data: TaskData, now: string, ctx?: RequestContext): void {
  // Durable counter (db.ts's id_counters, migration 008): deleteTaskRows empties `attempts` for a
  // deleted task, while attempt.started/attempt.completed remain in the append-only outbox and
  // `events` under this id.
  const seq = nextSeq(db, "AT", () => seedAttemptCounter(db));
  const newId = `AT-${String(seq).padStart(4, "0")}`;
  const actor = redactString(resolveActor(ctx) ?? "") || null;
  const startCommit = resolveCurrentCommit(data);
  db.query(
    `INSERT INTO attempts (id,seq,task_id,actor,start_commit,end_commit,outcome,summary,started_at,ended_at)
     VALUES ($id,$seq,$task_id,$actor,$start_commit,NULL,NULL,NULL,$started_at,NULL)`
  ).run({ $id: newId, $seq: seq, $task_id: taskId, $actor: actor, $start_commit: startCommit, $started_at: now });
  insertEvent(db, "attempt_start", taskId, { attempt_id: newId, start_commit: startCommit }, ctx);
  enqueueOutbox(db, {
    eventType: "attempt.started",
    aggregateType: "attempt",
    aggregateId: newId,
    discriminator: "started",
    payload: { attempt_id: newId, task_id: taskId, state: "started" },
  });
}

function closeAttemptRow(
  db: Database,
  attemptId: string,
  taskId: string,
  fields: { outcome: AttemptOutcome; summary: string; endCommit: string; endedAt: string },
  ctx?: RequestContext
): void {
  db.query(
    `UPDATE attempts SET outcome=$outcome, summary=$summary, end_commit=$end_commit, ended_at=$ended_at WHERE id=$id`
  ).run({
    $id: attemptId, $outcome: fields.outcome, $summary: redactString(fields.summary), $end_commit: fields.endCommit,
    $ended_at: fields.endedAt,
  });
  insertEvent(db, "attempt_end", taskId, { attempt_id: attemptId, outcome: fields.outcome, end_commit: fields.endCommit }, ctx);
  enqueueOutbox(db, {
    eventType: "attempt.completed",
    aggregateType: "attempt",
    aggregateId: attemptId,
    discriminator: "completed",
    payload: { attempt_id: attemptId, task_id: taskId, outcome: fields.outcome },
  });
}

function findOpenAttemptId(db: Database, taskId: string): string | null {
  const row = db
    // ORDER BY seq, not id: `AT-NNNN` is TEXT and its zero-padding is only 4 wide, so past 9999 a
    // lexicographic id sort would return a stale "newest". seq is the monotonic INTEGER counter.
    .query("SELECT id FROM attempts WHERE task_id=$task_id AND ended_at IS NULL ORDER BY seq DESC LIMIT 1")
    .get({ $task_id: taskId }) as { id: string } | null;
  return row ? row.id : null;
}

// Called from inside updateTask's transaction (see above) with the status the row is transitioning
// FROM (already read) and the TaskData it's transitioning TO (not yet committed to the row, but
// already reflects the caller's intent). Deliberately keyed purely on the in_progress boundary, not
// on `command`, so it fires identically no matter which command drove the transition.
function handleAttemptTransition(
  db: Database,
  taskId: string,
  data: TaskData,
  prevStatus: string,
  command: string,
  detail: Record<string, unknown>,
  now: string,
  ctx?: RequestContext
): void {
  const IN_PROGRESS = "in_progress";
  const enteringInProgress = data.status === IN_PROGRESS && prevStatus !== IN_PROGRESS;
  const leavingInProgress = prevStatus === IN_PROGRESS && data.status !== IN_PROGRESS;
  if (!enteringInProgress && !leavingInProgress) return;

  if (enteringInProgress) {
    const staleOpenId = findOpenAttemptId(db, taskId);
    if (staleOpenId) {
      closeAttemptRow(db, staleOpenId, taskId, {
        outcome: "superseded",
        summary: "Superseded by a new attempt starting before this one was closed.",
        endCommit: resolveCurrentCommit(data),
        endedAt: now,
      }, ctx);
    }
    openAttemptRow(db, taskId, data, now, ctx);
    return;
  }

  // leavingInProgress
  const openId = findOpenAttemptId(db, taskId);
  if (!openId) return; // nothing was open to close (e.g. DB predates this feature) — nothing to do
  const outcome: AttemptOutcome = ATTEMPT_FORWARD_STATUSES.has(data.status) ? "succeeded" : "abandoned";
  closeAttemptRow(db, openId, taskId, {
    outcome,
    summary: buildAttemptSummary(command, detail, prevStatus, data.status),
    endCommit: resolveCurrentCommit(data),
    endedAt: now,
  }, ctx);
}

export function listAttempts(taskId: string): AttemptRecord[] {
  const db = getDb();
  try {
    const rows = db.query("SELECT * FROM attempts WHERE task_id=? ORDER BY seq").all(taskId) as AttemptRow[];
    return rows.map(rowToAttempt);
  } finally {
    db.close();
  }
}

// Independent-review gate (QA-0059): an opt-in, per-task policy requiring that the actor who
// recorded the task's final passing verification differ from the actor who handed the
// implementation off to test. Off by default (existing single-actor workflows -- one person or
// agent doing implementation, test, and review -- are completely unaffected until this is
// explicitly turned on for a task). Stored in its own task_policy table, the same additive pattern
// task_scope (QA-0058) already uses, rather than as a tasks column: it is optional per-task
// metadata with its own lifecycle, not a field every task row needs, and keeping it out of
// TaskData/frontmatter means the many existing TaskData object literals elsewhere in this repo
// (commands/*.ts, tests) never need to change to keep type-checking.
// Phase 9: writes ALL seven columns in one statement. Used both by createTask's derivation path
// (inside its own transaction) and by setTaskPolicy below, so the row shape is produced in exactly
// one place. Callers must already hold a transaction/lock.
function insertTaskPolicyRow(db: Database, taskId: string, policy: TaskPolicy, now: string): void {
  const columns = POLICY_KEYS.map((k) => POLICY_COLUMNS[k]);
  const params: Record<string, string> = { $task_id: taskId, $created_at: now, $updated_at: now };
  for (const key of POLICY_KEYS) params[`$${POLICY_COLUMNS[key]}`] = policy[key] ? "true" : "false";
  db.query(
    `INSERT INTO task_policy (task_id, ${columns.join(", ")}, created_at, updated_at)
     VALUES ($task_id, ${columns.map((c) => `$${c}`).join(", ")}, $created_at, $updated_at)`
  ).run(params);
}

function updateTaskPolicyRow(db: Database, taskId: string, policy: TaskPolicy, now: string): void {
  const assignments = POLICY_KEYS.map((k) => `${POLICY_COLUMNS[k]}=$${POLICY_COLUMNS[k]}`);
  const params: Record<string, string> = { $task_id: taskId, $updated_at: now };
  for (const key of POLICY_KEYS) params[`$${POLICY_COLUMNS[key]}`] = policy[key] ? "true" : "false";
  db.query(`UPDATE task_policy SET ${assignments.join(", ")}, updated_at=$updated_at WHERE task_id=$task_id`).run(params);
}

// PARTIAL OVERLAY, matching upsertProjectProfile's documented semantics below: only the flags
// PRESENT in `patch` change; every absent flag keeps its stored value. With no row yet, the base is
// LEGACY_POLICY (all false) -- so `aiqa policy set <id> --enforce-scope` on a legacy task can never
// silently tighten the other six. The recorded `policy_set` event detail carries ONLY the changed
// subset, keyed by column name (so a Phase-8-era `{ require_independent_reviewer: true }` event and
// this phase's are the same shape).
export function setTaskPolicy(taskId: string, patch: Partial<TaskPolicy>): TaskPolicy {
  const keys = POLICY_KEYS.filter((k) => patch[k] !== undefined);
  if (keys.length === 0) {
    throw new Error("no policy flags given: pass at least one policy flag to change");
  }
  const db = getDb();
  try {
    if (!db.query("SELECT 1 FROM tasks WHERE id=?").get(taskId)) {
      throw new Error(`Task not found: ${taskId}`);
    }
    const now = nowIso();
    let resolved: TaskPolicy = LEGACY_POLICY;
    const tx = db.transaction(() => {
      const existing = db.query("SELECT task_id FROM task_policy WHERE task_id=?").get(taskId) as { task_id: string } | null;
      const base = existing ? resolveTaskPolicy(db, taskId) : { ...LEGACY_POLICY };
      resolved = { ...base };
      const detail: Record<string, boolean> = {};
      for (const key of keys) {
        resolved[key] = patch[key] as boolean;
        detail[POLICY_COLUMNS[key]] = patch[key] as boolean;
      }
      if (existing) updateTaskPolicyRow(db, taskId, resolved, now);
      else insertTaskPolicyRow(db, taskId, resolved, now);
      insertEvent(db, "policy_set", taskId, detail);
    });
    tx();
    return resolved;
  } finally {
    db.close();
  }
}

export function getTaskPolicy(taskId: string): TaskPolicy {
  const db = getDb();
  try {
    return resolveTaskPolicy(db, taskId);
  } finally {
    db.close();
  }
}

// Kept exported as thin wrappers over the generalized API above so src/commands/policy.ts and
// test/commands/done.independent-review.test.ts need zero edits for this phase. Touching only the
// one column each is a property of setTaskPolicy's partial overlay, not of these wrappers.
export function setIndependentReviewPolicy(taskId: string, enabled: boolean): void {
  setTaskPolicy(taskId, { requireIndependentReviewer: enabled });
}

export function getIndependentReviewPolicy(taskId: string): boolean {
  return getTaskPolicy(taskId).requireIndependentReviewer;
}

// The two actor lookups the independent-review gate compares. Both take the ALREADY-OPEN db handle
// doneProblems has (rather than opening a fresh connection), since this runs as part of that same
// gate check.
//
// "Actor who did the implementation work" is read as the actor of the most recent `aiqa move`
// event that handed this task from implementation to test (status -> ready_for_manual_test) --
// that transition is the natural, already-existing boundary between "implementing" and
// "testing/reviewing" this repo's workflow enforces (src/commands/next.ts's ROLE_STATUSES), so no
// new "who is the implementer" bookkeeping had to be invented.
export function implementationActor(db: Database, taskId: string): string | null {
  const rows = db
    .query("SELECT detail, actor FROM events WHERE task_id=$task_id AND command='move' ORDER BY id DESC")
    .all({ $task_id: taskId }) as { detail: string; actor: string | null }[];
  for (const row of rows) {
    let detail: { to?: unknown };
    try {
      detail = JSON.parse(row.detail);
    } catch {
      continue;
    }
    if (detail.to === "ready_for_manual_test") return row.actor;
  }
  return null;
}

// Phase 8 (docs/architecture/agent-work-ledger-plan.md Section 9): reviews table. Replaces the
// old actor-diffing inference this comment block used to describe (implementationActor() vs.
// "final verification actor") with a real, queryable reviews row -- finalVerificationActor() is
// deleted entirely (no remaining caller); implementationActor() above is kept (and now exported)
// since resolvedImplementerActor() (src/core/reviews.ts) still uses it as its primary source,
// falling back to the newest actor-bearing attempts row only when it returns null.

export interface ReviewedState {
  repoRoot: string;
  commit: string;
  diffHash: string;
}

// Single combined git-state resolution for review validity: exactly ONE `rev-parse HEAD` call
// feeds BOTH the returned commit and the hash input, so a commit landing between two separate
// rev-parse calls can never produce a reviewed_commit that disagrees with the HEAD baked into the
// hash (a split-call version of this would be a real, if narrow, race).
//
// Honesty notes (documented once here, not repeated at every call site):
// - Machine-local hash: reviewed_diff_hash is only meaningfully comparable within one machine/git
//   installation, matching the existing service-mode caveat that the daemon needs the task's repo
//   on its own filesystem. Different git versions/configs can format `git diff` differently even
//   for byte-identical trees.
// - Untracked files are hashed by PATH LIST ONLY, not content (by design, user-confirmed): a new
//   untracked file invalidates a review, but editing the content of an already-untracked file
//   between two checks does not change the hash.
// - Submodules: a change inside a submodule (its checked-out commit, or dirty state within it)
//   does not appear in the parent repo's `git diff`/`ls-files` output used here, so it does not
//   invalidate a review of the parent repo.
// - Zero-commit / bare / unresolvable repos: `git rev-parse HEAD` failing (no commits yet, a bare
//   repo, or any other rev-parse failure) is treated uniformly as "cannot resolve state" (null),
//   not distinguished further -- a single generic null return is sufficient for callers here.
export function currentReviewedState(data: TaskData, cache?: Map<string, ReviewedState | null>): ReviewedState | null {
  const repoRoot = resolveTaskRepoRoot(data);
  if (!repoRoot) return null;
  if (cache?.has(repoRoot)) return cache.get(repoRoot) ?? null;

  let commit: string;
  try {
    commit = runGitAt(repoRoot, ["rev-parse", "HEAD"]).trim();
    if (!commit) {
      cache?.set(repoRoot, null);
      return null;
    }
  } catch {
    cache?.set(repoRoot, null);
    return null;
  }

  let diff: string;
  let untracked: string;
  try {
    // FIX F1: runGitAt's default maxBuffer (Node's 1MiB) can throw ENOBUFS on a real project's
    // uncommitted diff, permanently blocking `aiqa done` once policy is on. Follow verify.ts's
    // defaultExec precedent (an explicit 64MiB maxBuffer) here too.
    // FIX F2: hardened flags for cross-process/cross-machine/cross-git-version determinism -- git
    // diff text is not a stable function of tree state alone across diff.algorithm,
    // mnemonicPrefix, core.abbrev, renames, or textconv settings.
    diff = runGitAt(
      repoRoot,
      ["-c", "core.abbrev=40", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--binary", "HEAD"],
      { maxBuffer: 64 * 1024 * 1024 }
    );
    untracked = runGitAt(repoRoot, ["ls-files", "--others", "--exclude-standard"])
      .split("\n")
      .map((s) => s.trim())
      .filter(Boolean)
      .sort()
      .join("\n");
  } catch {
    cache?.set(repoRoot, null);
    return null;
  }

  const diffHash = sha256Hex([commit, diff, untracked].join("\0"));
  const result: ReviewedState = { repoRoot, commit, diffHash };
  cache?.set(repoRoot, result);
  return result;
}

// The independent-review gate, folded into doneProblems below. Two independent rules:
//
// STEP A (policy-INDEPENDENT, user-confirmed): a still-valid (matches the current commit/diff)
// non-approved verdict always blocks `aiqa done`, regardless of whether the require-independent-
// reviewer policy is on. FIX F18: this rule is itself conditional on repo resolvability -- if
// currentReviewedState() can't resolve the task's repo, there is no state to look this up against,
// so this rule silently cannot run either (folded into the same early-return below).
//
// STEP B (policy-GATED): when the policy is on, a currently-valid approval by an actor distinct
// from the resolved implementer is required.
//
// FIX F14: doneProblems() below returns early for role==="epic" BEFORE this function is ever
// called -- the policy-independent STEP A block above therefore does NOT apply to epics, matching
// the lease gate's (activeLeaseProblems) same epic carve-out. This is a stated, deliberate
// carve-out, not an oversight.
// STEP C (Phase 9, policy-GATED on `require_human_approval`): a currently-valid `approved` review
// whose reviewer_principal_id joins to a `principals` row with type='human'. Lives INSIDE
// reviewProblems so currentReviewedState()/currentValidReview() are computed ONCE for all three
// steps rather than twice. Independent of `require_independent_reviewer` -- either, both, or
// neither may be on.
//
// Fable FIX 2: both of reviewProblems' early returns below now consult the RESOLVED policy rather
// than `require_independent_reviewer` alone. Before this phase they keyed on that single flag, so
// `require_human_approval` on + `require_independent_reviewer` off would have early-returned past
// STEP C entirely -- a FAIL-OPEN hole contradicting this phase's own fail-closed rule.
//
// LOUD LIMITATION (new Section 8 risk 18, documented as loudly as risk 14 documents its sibling):
// ensureLocalOperatorPrincipal() (src/core/principals.ts) inserts the shared `local-operator`
// principal with type='human', so in local-trust mode (the CLI, and local-mode HTTP via
// localHumanContext()) EVERY review is human-typed -- INCLUDING one submitted by an agent driving
// the CLI. This gate only becomes a real control in service mode, where an agent authenticates with
// an agent-typed principal token.
function humanApprovalProblems(db: Database, data: TaskData, valid: ReviewRecordLike | null): string[] {
  const hint = policyDisableHint(data.id, "requireHumanApproval");
  if (!valid || valid.verdict !== "approved") {
    return [
      `${data.id} requires a currently-valid approved review submitted by a HUMAN principal, and none exists; ` +
        `submit one (aiqa review submit ${data.id} --verdict approved) or disable this gate with ${hint}`,
    ];
  }
  const row = db.query("SELECT type FROM principals WHERE id=?").get(valid.reviewerPrincipalId) as { type: string } | null;
  if (!row || row.type !== "human") {
    return [
      `review ${valid.id} approving ${data.id} was submitted by a ${row ? row.type : "unknown"}-typed principal; ` +
        `require_human_approval requires a human principal; disable this gate with ${hint}`,
    ];
  }
  return [];
}

// Structural subset of reviews.ts's ReviewRecord -- only the fields the two policy steps below read.
// Avoids importing the full interface (and its verdict union) purely for a parameter type.
type ReviewRecordLike = { id: string; verdict: string; reviewerActor: string; reviewerPrincipalId: string; findings: string };

function reviewProblems(db: Database, data: TaskData, cache?: Map<string, ReviewedState | null>): string[] {
  const policy = resolveTaskPolicy(db, data.id);
  const state = currentReviewedState(data, cache);
  if (!state) {
    // FIX F18 + Fable FIX 2: policy off + unresolvable repo -> STEP A also can't run (no state to
    // check against). With EITHER review-shaped gate on, fail closed and name both escape hatches
    // that are actually engaged.
    const engaged = ([
      "requireIndependentReviewer",
      "requireHumanApproval",
    ] as const).filter((k) => policy[k]);
    if (engaged.length === 0) return [];
    return [
      `cannot resolve ${data.id}'s repo to validate its review evidence (repo not configured or git command failed); ` +
        `disable with ${engaged.map((k) => policyDisableHint(data.id, k)).join(" and ")}`,
    ];
  }

  const valid = currentValidReview(db, data.id, state);

  // STEP A: policy-independent.
  if (valid && valid.verdict !== "approved") {
    return [`review ${valid.id} by ${valid.reviewerActor} requested changes / was rejected: ${valid.findings}`];
  }

  const problems: string[] = [];

  // STEP B: policy-gated on require_independent_reviewer. Fable FIX 2: accumulates instead of
  // returning, so STEP C below still runs when both flags are on.
  if (policy.requireIndependentReviewer) problems.push(...independentReviewerProblems(db, data, valid));

  // STEP C: policy-gated on require_human_approval.
  if (policy.requireHumanApproval) problems.push(...humanApprovalProblems(db, data, valid));

  return problems;
}

function independentReviewerProblems(db: Database, data: TaskData, valid: ReviewRecordLike | null): string[] {
  const hint = policyDisableHint(data.id, "requireIndependentReviewer");
  if (!valid) {
    const newest = db.query("SELECT id FROM reviews WHERE task_id=? ORDER BY rowid DESC LIMIT 1").get(data.id) as
      | { id: string }
      | null;
    return [
      `${data.id} requires an independent review of the current commit and working tree` +
        (newest
          ? ` (the most recent review is stale: ${newest.id} reviewed a different commit/diff)`
          : `; run \`aiqa review submit ${data.id} ...\``) +
        `; disable this gate with ${hint}`,
    ];
  }

  const implementer = resolvedImplementerActor(db, data.id);
  if (implementer === null) {
    return [
      `cannot determine who implemented ${data.id}; the independent-review policy requires attributable implementation evidence (set AIQA_ACTOR on the implementing commands); disable this gate with ${hint}`,
    ];
  }
  const reviewer = db.query("SELECT name FROM principals WHERE id=?").get(valid.reviewerPrincipalId) as { name: string } | null;
  const reviewEvents = db.query("SELECT detail, actor FROM events WHERE task_id=? AND command='review.submit' ORDER BY id DESC").all(data.id) as Array<{ detail: string; actor: string | null }>;
  const localOnlyReviewer = reviewEvents.some((event) => {
    try {
      const detail = JSON.parse(event.detail) as { review_id?: unknown; review_origin?: unknown };
      return reviewer?.name === "local-operator" && event.actor === valid.reviewerActor && detail.review_id === valid.id && detail.review_origin === "local";
    } catch { return false; }
  });
  if (!localOnlyReviewer && !resolvedImplementerPrincipalId(db, data.id)) {
    return [`cannot determine authenticated implementer of ${data.id}; record a new implementation attempt; disable this gate with ${hint}`];
  }
  if (isImplementer(db, data.id, valid.reviewerPrincipalId, valid.reviewerActor)) {
    return [
      `review ${valid.id} was submitted by the same actor ("${implementer}") who implemented ${data.id}; independent review requires a different actor; disable this gate with ${hint}`,
    ];
  }
  return [];
}

// Change-scope manifest (QA-0058): lets a task optionally declare the files/globs it expects to
// touch, so `aiqa done`/`aiqa show` can warn when the actual git diff strays outside that declared
// scope -- the failure mode this targets is an implementer touching many unrelated files beyond a
// task's stated intent, which makes review much harder. Stored in its own task_scope table (like
// verification_runs above) rather than as extra tasks columns: it's optional per-task metadata with
// its own lifecycle (set once, maybe updated), not a field every task row carries.
export type TaskScope = {
  taskId: string;
  files: string[];
  globs: string[];
  baselineRepo: string;
  baselineCommit: string;
  createdAt: string;
  updatedAt: string;
};

type TaskScopeRow = {
  task_id: string; files: string; globs: string; baseline_repo: string; baseline_commit: string;
  created_at: string; updated_at: string;
};

function rowToTaskScope(row: TaskScopeRow): TaskScope {
  return {
    taskId: row.task_id,
    files: JSON.parse(row.files || "[]"),
    globs: JSON.parse(row.globs || "[]"),
    baselineRepo: row.baseline_repo,
    baselineCommit: row.baseline_commit,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Resolves the filesystem repo the scope check should diff against: the task's own `repo` field
// (set via `aiqa new --repo`, or editable later) takes precedence as the most specific context to
// this task; the project profile's repo (`aiqa project set --repo`) is the fallback so tasks
// created without an explicit --repo still resolve one. resolveRepoRoot (src/core/git.ts) turns
// either candidate into a real, existing repo root, or null if neither is a usable git repo.
export function resolveTaskRepoRoot(data: TaskData): string | null {
  const candidates = [data.repo, loadProjectProfile(data.project)?.repo].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );
  for (const candidate of candidates) {
    const root = resolveRepoRoot(candidate);
    if (root) return root;
  }
  return null;
}

// HEAD that verification evidence for this task is pinned to and compared against: the task's own
// project repo (resolveTaskRepoRoot), falling back to the aiqa store repo only when the task has no
// usable repo. null = no resolvable HEAD. `aiqa verify` records and every freshness check compares
// through this one function so the two sides can never disagree about which repo they mean.
export function taskHeadCommit(data: TaskData): string | null {
  return headOfRepoPaths(taskRepoCandidates(data));
}

function taskRepoCandidates(data: TaskData): string[] {
  return [data.repo, loadProjectProfile(data.project)?.repo].filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );
}

// First candidate path that resolves a HEAD wins (one `git rev-parse HEAD`, which also covers the
// repo-exists check); none -> the store repo's HEAD. Also used by remote verify, where only the
// task's own `repo` string is known.
export function headOfRepoPaths(paths: string[]): string | null {
  for (const p of paths) {
    try {
      return runGitAt(p, ["rev-parse", "HEAD"]).trim();
    } catch {
      // not a usable repo; try the next candidate
    }
  }
  return resolveHeadOnce();
}

// Evidence recorded before verify was pinned to the project repo holds the STORE HEAD. A hash that
// is not a commit object in the task's project repo can therefore only be a legacy store hash:
// compare it against the store HEAD, like with like.
function isLegacyStoreHash(data: TaskData, commit: string): boolean {
  if (!commit || !/^[0-9a-fA-F]{4,40}$/.test(commit)) return false;
  const root = resolveTaskRepoRoot(data);
  if (!root) return false;
  try {
    runGitAt(root, ["cat-file", "-e", `${commit}^{commit}`]);
    return false;
  } catch {
    return true;
  }
}

// Upsert-by-task-id: setting scope again overlays the given fields onto whatever's already stored
// (an omitted `files`/`globs` keeps its previous value), matching upsertProjectProfile's overlay
// semantics above. `baselineCommit` is captured automatically from the resolved repo's current HEAD
// the FIRST time scope is set for a task (an explicit `--baseline` always wins) -- this is the
// closest available proxy for "the task's repo/branch/commit context ... or since it was created"
// from the acceptance criteria: whatever HEAD looked like when scope was declared becomes the
// starting line every later `aiqa done`/`aiqa show` diffs against, and it is never silently
// re-captured on a later `scope set` call (which would quietly move the goalposts backward).
export function setTaskScope(
  taskId: string,
  fields: { files?: string[]; globs?: string[]; baselineCommit?: string }
): TaskScope {
  const db = getDb();
  try {
    const { data } = loadTaskWith(db, taskId);
    const tx = db.transaction(() => {
      const existing = db.query("SELECT * FROM task_scope WHERE task_id=$task_id").get({ $task_id: taskId }) as
        | TaskScopeRow
        | null;
      const now = nowIso();
      const files = fields.files ?? (existing ? JSON.parse(existing.files || "[]") : []);
      const globs = fields.globs ?? (existing ? JSON.parse(existing.globs || "[]") : []);
      const repoRoot = resolveTaskRepoRoot(data) ?? "";
      let baselineCommit = fields.baselineCommit ?? existing?.baseline_commit ?? "";
      let baselineRepo = existing?.baseline_repo ?? "";
      if (!existing && !fields.baselineCommit && repoRoot) {
        try {
          baselineCommit = runGitAt(repoRoot, ["rev-parse", "HEAD"]).trim();
        } catch {
          baselineCommit = "";
        }
      }
      if (!baselineRepo && repoRoot) baselineRepo = repoRoot;
      if (existing) {
        db.query(
          `UPDATE task_scope SET files=$files, globs=$globs, baseline_repo=$baseline_repo,
             baseline_commit=$baseline_commit, updated_at=$updated_at WHERE task_id=$task_id`
        ).run({
          $task_id: taskId, $files: JSON.stringify(files), $globs: JSON.stringify(globs),
          $baseline_repo: baselineRepo, $baseline_commit: baselineCommit, $updated_at: now,
        });
      } else {
        db.query(
          `INSERT INTO task_scope (task_id,files,globs,baseline_repo,baseline_commit,created_at,updated_at)
           VALUES ($task_id,$files,$globs,$baseline_repo,$baseline_commit,$created_at,$updated_at)`
        ).run({
          $task_id: taskId, $files: JSON.stringify(files), $globs: JSON.stringify(globs),
          $baseline_repo: baselineRepo, $baseline_commit: baselineCommit, $created_at: now, $updated_at: now,
        });
      }
      insertEvent(db, "scope_set", taskId, { files, globs, baseline_commit: baselineCommit });
    });
    tx();
    const row = db.query("SELECT * FROM task_scope WHERE task_id=$task_id").get({ $task_id: taskId }) as TaskScopeRow;
    return rowToTaskScope(row);
  } finally {
    db.close();
  }
}

export function getTaskScope(taskId: string): TaskScope | null {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM task_scope WHERE task_id=$task_id").get({ $task_id: taskId }) as
      | TaskScopeRow
      | null;
    return row ? rowToTaskScope(row) : null;
  } finally {
    db.close();
  }
}

export type ScopeCheckResult =
  | { manifestSet: false }
  | { manifestSet: true; checked: false; reason: string }
  | { manifestSet: true; checked: true; changedFiles: string[]; outOfScopeFiles: string[]; baselineCommit: string; repoRoot: string };

// The read side `aiqa done`/`aiqa show` both call: is there a scope manifest for this task, and if
// so, does the actual git diff (working tree vs the manifest's recorded baseline) stray outside it?
// Deliberately returns a descriptive "not checked" result rather than throwing when the repo/commit
// context can't be resolved (no repo path configured, repo no longer present, baseline commit no
// longer valid in that repo) -- an unresolvable repo is a workflow gap, not grounds to block a task
// or crash the caller; callers surface `reason` as an informational note instead of a warning.
// Phase 9 risk-3 mitigation: an optional per-call memo for changedFilesSince(), threaded through
// computeScopeCheck/checkRepoBinding/dirtyWorktreeFiles so one doneProblems() call doesn't shell out
// to git three times for the same (repoRoot, baseline) pair. Keyed on BOTH the repo root and the
// baseline commit -- the three consumers use different baselines (a scope manifest's recorded
// baseline vs. "" meaning HEAD), and memoizing across them would silently return the wrong answer.
export type ChangedFilesMemo = Map<string, string[]>;

function changedFilesMemoized(repoRoot: string, baselineCommit: string, memo?: ChangedFilesMemo): string[] {
  if (!memo) return changedFilesSince(repoRoot, baselineCommit);
  const key = `${repoRoot}\u0000${baselineCommit}`;
  const hit = memo.get(key);
  if (hit) return hit;
  const files = changedFilesSince(repoRoot, baselineCommit);
  memo.set(key, files);
  return files;
}

export function computeScopeCheck(taskId: string, memo?: ChangedFilesMemo): ScopeCheckResult {
  const scope = getTaskScope(taskId);
  if (!scope) return { manifestSet: false };
  const { data } = loadTask(taskId);
  const repoRoot = resolveTaskRepoRoot(data);
  if (!repoRoot) {
    return { manifestSet: true, checked: false, reason: "no resolvable repo path (set --repo on the task or `aiqa project set --repo`)" };
  }
  let changedFiles: string[];
  try {
    changedFiles = changedFilesMemoized(repoRoot, scope.baselineCommit, memo);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { manifestSet: true, checked: false, reason: `git diff against baseline failed: ${msg}` };
  }
  return {
    manifestSet: true,
    checked: true,
    changedFiles,
    outOfScopeFiles: outOfScopeFiles(changedFiles, scope.files, scope.globs),
    baselineCommit: scope.baselineCommit,
    repoRoot,
  };
}

// Repository/worktree binding (FEAT-10, QA-0062): a task's `repo`/`branch` fields (set via
// `aiqa new --repo/--branch`, or edited later) are more than free-text metadata once something
// actually checks them -- they let a command boundary confirm that the working directory it is
// ACTUALLY being run from is the checkout the task claims, guarding against the exact failure
// mode of an agent running `aiqa done`/etc. from the wrong clone entirely. This is a different
// question from the change-scope manifest above: scope asks "within a correctly-checked-out
// repo, did the diff stray outside the declared files?"; this asks "is the operator's shell even
// sitting in the right repo/branch in the first place?" -- so it deliberately resolves `cwd`
// (where the command is invoked from), not the task's own resolved repo path a second time.
export type RepoBindingCheck =
  | { checked: false; reason: string }
  | {
      checked: true;
      repoMismatch: boolean;
      branchMismatch: boolean;
      declaredRepo: string;
      declaredBranch: string;
      cwdRepoRoot: string;
      cwdBranch: string;
      unrelatedDirtyFiles: string[];
    };

// `cwd` defaults to process.cwd() for real callers; tests pass an explicit tmp repo path so the
// check never depends on the actual working directory the test runner happens to start in.
export function checkRepoBinding(taskId: string, cwd: string = process.cwd(), memo?: ChangedFilesMemo): RepoBindingCheck {
  const { data } = loadTask(taskId);
  if (!data.repo || !data.repo.trim()) {
    return { checked: false, reason: "task has no repo declared (set via `aiqa new --repo`, or edit the task's repo field)" };
  }
  const declaredRoot = resolveRepoRoot(data.repo);
  if (!declaredRoot) {
    return { checked: false, reason: `declared repo does not resolve to a git repo: ${data.repo}` };
  }
  const cwdRoot = resolveRepoRoot(cwd);
  if (!cwdRoot) {
    return { checked: false, reason: `current working directory is not inside a git repo: ${cwd}` };
  }

  let cwdBranch = "";
  try {
    cwdBranch = runGitAt(cwdRoot, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  } catch {
    // Detached HEAD or an otherwise unresolvable branch name: leave cwdBranch as "" so the
    // branch-mismatch check below (which requires a non-empty cwdBranch) is simply skipped.
  }

  const repoMismatch = declaredRoot !== cwdRoot;
  const declaredBranch = (data.branch || "").trim();
  const branchMismatch = declaredBranch.length > 0 && cwdBranch.length > 0 && cwdBranch !== declaredBranch;

  // Unrelated dirty changes: reuses the change-scope manifest concept (QA-0058) rather than
  // duplicating it. In a mismatched repo there is nothing this task could legitimately be
  // touching, so every dirty/untracked file there is unrelated by definition. In a matched repo,
  // "unrelated" only has meaning relative to a declared scope manifest -- with no manifest set,
  // there's no declared intent to compare against, so nothing is flagged here (computeScopeCheck
  // above already covers scope drift within a correctly-checked-out repo).
  let unrelatedDirtyFiles: string[] = [];
  if (repoMismatch) {
    try {
      unrelatedDirtyFiles = changedFilesMemoized(cwdRoot, "", memo);
    } catch {
      unrelatedDirtyFiles = [];
    }
  } else {
    const scope = getTaskScope(taskId);
    if (scope) {
      try {
        const changed = changedFilesMemoized(cwdRoot, scope.baselineCommit, memo);
        unrelatedDirtyFiles = outOfScopeFiles(changed, scope.files, scope.globs);
      } catch {
        unrelatedDirtyFiles = [];
      }
    }
  }

  return {
    checked: true,
    repoMismatch,
    branchMismatch,
    declaredRepo: declaredRoot,
    declaredBranch,
    cwdRepoRoot: cwdRoot,
    cwdBranch,
    unrelatedDirtyFiles,
  };
}

// Renders checkRepoBinding's result as zero or more human-readable warning lines -- shared by
// `aiqa done` and `aiqa check-repo` so the two boundaries never drift on wording. Returns an empty
// array both when everything matches AND when the check couldn't be resolved (an unresolvable repo
// is a workflow gap surfaced separately via `reason`, not grounds for a warning here -- same
// reasoning as computeScopeCheck's `checked: false` above).
// Phase 9: the two mismatch sentences are extracted into shared templates so the new
// repoBindingProblems() gate below emits IDENTICAL wording to the long-standing warning path.
// formatRepoBindingWarnings itself is otherwise untouched -- three unit tests
// (test/core/repo-binding.test.ts) assert its exact output.
function repoMismatchMessage(taskId: string, check: Extract<RepoBindingCheck, { checked: true }>): string {
  return `${taskId} declares repo ${check.declaredRepo}, but the current working directory resolves to a different repo (${check.cwdRepoRoot}). Run this command from the task's own checkout.`;
}

function branchMismatchMessage(taskId: string, check: Extract<RepoBindingCheck, { checked: true }>): string {
  return `${taskId} declares branch ${check.declaredBranch}, but the current working directory is on branch ${check.cwdBranch}.`;
}

export function formatRepoBindingWarnings(taskId: string, check: RepoBindingCheck): string[] {
  if (!check.checked) return [];
  const warnings: string[] = [];
  if (check.repoMismatch) {
    warnings.push(repoMismatchMessage(taskId, check));
  }
  if (check.branchMismatch) {
    warnings.push(branchMismatchMessage(taskId, check));
  }
  if (check.unrelatedDirtyFiles.length > 0) {
    warnings.push(
      `${taskId}: ${check.unrelatedDirtyFiles.length} unrelated dirty/untracked file(s) present in ${check.cwdRepoRoot} that aren't part of this task's own work: ${check.unrelatedDirtyFiles.join(", ")}.`
    );
  }
  return warnings;
}

type ProjectProfileRow = {
  project: string; repo: string; branch: string; test_cmd: string; typecheck_cmd: string;
  build_cmd: string; default_risk: string; prefix: string | null;
  github_repo: string | null; github_since: string | null; github_cursor: string | null;
  created_at: string; updated_at: string;
};

function rowToProjectProfile(row: ProjectProfileRow): ProjectProfile {
  return {
    project: row.project, repo: row.repo, branch: row.branch, testCmd: row.test_cmd,
    typecheckCmd: row.typecheck_cmd, buildCmd: row.build_cmd, defaultRisk: row.default_risk,
    prefix: row.prefix ?? null,
    githubRepo: row.github_repo ?? null, githubSince: row.github_since ?? null, githubCursor: row.github_cursor ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

const PROJECT_PREFIX_PATTERN = /^[A-Z]{2,8}$/;

// Task 5 (prefix-integrity hardening): format + reserved-list validation now lives HERE, the one
// write path every future auto-derivation would also go through, instead of the CLI layer
// (src/commands/project.ts's former assertValidProjectPrefix). Uniqueness across projects is no
// longer checked by a plain SELECT here (a TOCTOU race against a concurrent writer) -- migration
// 010's `idx_project_prefix` UNIQUE index is the actual defense; the INSERT/UPDATE below just lets
// that constraint fire and turns its raw SQLite error into a legible one.
function assertValidProjectPrefix(prefix: string): void {
  if (!PROJECT_PREFIX_PATTERN.test(prefix)) {
    throw new Error("--prefix must be 2-8 uppercase letters (A-Z)");
  }
  if ((RESERVED_TASK_PREFIXES as readonly string[]).includes(prefix)) {
    throw new Error(`--prefix "${prefix}" is reserved and cannot be used for a project`);
  }
}

// Upsert-by-project-name: `aiqa project set` is always "create if missing, otherwise overlay the
// given fields onto the existing row" — a field omitted from `fields` (undefined) keeps its current
// stored value rather than being blanked out, so repeated narrow `project set --test-cmd ...` calls
// don't clobber a repo/branch set earlier in a separate call.
export function upsertProjectProfile(
  project: string,
  fields: { repo?: string; branch?: string; testCmd?: string; typecheckCmd?: string; buildCmd?: string; defaultRisk?: string; prefix?: string;
    // GitHub sync: undefined keeps the stored repo, null turns sync off, a string turns it on.
    githubRepo?: string | null }
): ProjectProfile {
  if (fields.prefix !== undefined) assertValidProjectPrefix(fields.prefix);
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      const existing = db.query("SELECT * FROM project_profiles WHERE project=$project").get({ $project: project }) as
        | ProjectProfileRow
        | null;
      // Friendly conflict message ahead of the UNIQUE index below: re-setting a project's OWN
      // already-set prefix to the same value is explicitly allowed (idempotent), which is why this
      // excludes `project` itself, same as the CLI-layer check this replaces.
      if (fields.prefix) {
        const conflict = db
          .query("SELECT project FROM project_profiles WHERE prefix=$prefix AND project<>$project")
          .get({ $prefix: fields.prefix, $project: project }) as { project: string } | null;
        if (conflict) {
          throw new Error(`--prefix "${fields.prefix}" is already used by project "${conflict.project}"`);
        }
      }
      const now = nowIso();
      // GitHub opt-in: a NULL->repo or repo->different-repo (case-insensitive) change restarts the
      // cutoff (since=now) and drops the cursor; "off" clears only the repo and keeps since/cursor.
      let ghRepo = existing?.github_repo ?? null;
      let ghSince = existing?.github_since ?? null;
      let ghCursor = existing?.github_cursor ?? null;
      if (fields.githubRepo === null) {
        ghRepo = null;
      } else if (fields.githubRepo !== undefined && fields.githubRepo.toLowerCase() !== ghRepo?.toLowerCase()) {
        ghRepo = fields.githubRepo;
        ghSince = now;
        ghCursor = null;
      }
      const gh = { $github_repo: ghRepo, $github_since: ghSince, $github_cursor: ghCursor };
      if (!existing) {
        db.query(
          `INSERT INTO project_profiles (project,repo,branch,test_cmd,typecheck_cmd,build_cmd,default_risk,prefix,github_repo,github_since,github_cursor,created_at,updated_at)
           VALUES ($project,$repo,$branch,$test_cmd,$typecheck_cmd,$build_cmd,$default_risk,$prefix,$github_repo,$github_since,$github_cursor,$created_at,$updated_at)`
        ).run({
          ...gh,
          $project: project, $repo: fields.repo ?? "", $branch: fields.branch ?? "",
          $test_cmd: fields.testCmd ?? "", $typecheck_cmd: fields.typecheckCmd ?? "",
          $build_cmd: fields.buildCmd ?? "", $default_risk: fields.defaultRisk ?? "",
          $prefix: fields.prefix ?? null,
          $created_at: now, $updated_at: now,
        });
      } else {
        db.query(
          `UPDATE project_profiles SET repo=$repo, branch=$branch, test_cmd=$test_cmd, typecheck_cmd=$typecheck_cmd,
             build_cmd=$build_cmd, default_risk=$default_risk, prefix=$prefix,
             github_repo=$github_repo, github_since=$github_since, github_cursor=$github_cursor, updated_at=$updated_at WHERE project=$project`
        ).run({
          ...gh,
          $project: project,
          $repo: fields.repo ?? existing.repo,
          $branch: fields.branch ?? existing.branch,
          $test_cmd: fields.testCmd ?? existing.test_cmd,
          $typecheck_cmd: fields.typecheckCmd ?? existing.typecheck_cmd,
          $build_cmd: fields.buildCmd ?? existing.build_cmd,
          $default_risk: fields.defaultRisk ?? existing.default_risk,
          $prefix: fields.prefix ?? existing.prefix,
          $updated_at: now,
        });
      }
      insertEvent(db, "project_set", null, { project, ...fields });
    });
    tx();
    const row = db.query("SELECT * FROM project_profiles WHERE project=$project").get({ $project: project }) as ProjectProfileRow;
    return rowToProjectProfile(row);
  } finally {
    db.close();
  }
}

// Guarded by the repo and opt-in instant the run started with: a profile switched, turned off, or
// turned off and on again mid-run keeps its own cursor.
export function setProjectGithubCursor(project: string, cursor: string, repo: string, since: string): void {
  const db = getDb();
  try {
    db.query("UPDATE project_profiles SET github_cursor=$cursor WHERE project=$project AND lower(github_repo)=lower($repo) AND github_since=$since")
      .run({ $cursor: cursor, $project: project, $repo: repo, $since: since });
  } finally {
    db.close();
  }
}

export function loadProjectProfile(project: string): ProjectProfile | null {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM project_profiles WHERE project=$project").get({ $project: project }) as
      | ProjectProfileRow
      | null;
    return row ? rowToProjectProfile(row) : null;
  } finally {
    db.close();
  }
}

type TaskTemplateRow = {
  project: string; type: string; risk: string; criteria: string; testplan: string;
  regression_required: string; created_at: string; updated_at: string;
};

function rowToTaskTemplate(row: TaskTemplateRow): TaskTemplate {
  return {
    project: row.project, type: row.type, risk: row.risk,
    criteria: JSON.parse(row.criteria) as string[], testplan: JSON.parse(row.testplan) as string[],
    regressionRequired: row.regression_required === "true",
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

// Upsert-by-(project,type,risk): `aiqa template set` is always "create if missing, otherwise
// overlay the given fields onto the existing row", mirroring upsertProjectProfile's semantics above
// so a narrower follow-up `template set --project p --type bug --risk high --regression-required`
// call doesn't blank out criteria/testplan lines set by an earlier call for the same triple.
export function upsertTaskTemplate(
  project: string,
  type: TaskType,
  risk: string,
  fields: { criteria?: string[]; testplan?: string[]; regressionRequired?: boolean }
): TaskTemplate {
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      const existing = db
        .query("SELECT * FROM task_templates WHERE project=$project AND type=$type AND risk=$risk")
        .get({ $project: project, $type: type, $risk: risk }) as TaskTemplateRow | null;
      const now = nowIso();
      const criteriaJson = fields.criteria !== undefined ? JSON.stringify(fields.criteria) : undefined;
      const testplanJson = fields.testplan !== undefined ? JSON.stringify(fields.testplan) : undefined;
      const regressionRequired =
        fields.regressionRequired !== undefined ? (fields.regressionRequired ? "true" : "false") : undefined;
      if (!existing) {
        db.query(
          `INSERT INTO task_templates (project,type,risk,criteria,testplan,regression_required,created_at,updated_at)
           VALUES ($project,$type,$risk,$criteria,$testplan,$regression_required,$created_at,$updated_at)`
        ).run({
          $project: project, $type: type, $risk: risk,
          $criteria: criteriaJson ?? "[]", $testplan: testplanJson ?? "[]",
          $regression_required: regressionRequired ?? "false",
          $created_at: now, $updated_at: now,
        });
      } else {
        db.query(
          `UPDATE task_templates SET criteria=$criteria, testplan=$testplan, regression_required=$regression_required,
             updated_at=$updated_at WHERE project=$project AND type=$type AND risk=$risk`
        ).run({
          $project: project, $type: type, $risk: risk,
          $criteria: criteriaJson ?? existing.criteria,
          $testplan: testplanJson ?? existing.testplan,
          $regression_required: regressionRequired ?? existing.regression_required,
          $updated_at: now,
        });
      }
      insertEvent(db, "template_set", null, { project, type, risk, ...fields });
    });
    tx();
    const row = db
      .query("SELECT * FROM task_templates WHERE project=$project AND type=$type AND risk=$risk")
      .get({ $project: project, $type: type, $risk: risk }) as TaskTemplateRow;
    return rowToTaskTemplate(row);
  } finally {
    db.close();
  }
}

// The lookup `aiqa new` calls: an exact (project,type,risk) match, or null. Deliberately no
// wildcard/fallback matching across risk levels or projects -- a task with no exact match must
// behave exactly as it did before this feature existed (see core/template.ts's comment).
export function loadTaskTemplate(project: string, type: TaskType, risk: string): TaskTemplate | null {
  const db = getDb();
  try {
    const row = db
      .query("SELECT * FROM task_templates WHERE project=$project AND type=$type AND risk=$risk")
      .get({ $project: project, $type: type, $risk: risk }) as TaskTemplateRow | null;
    return row ? rowToTaskTemplate(row) : null;
  } finally {
    db.close();
  }
}

type PapercutRow = {
  id: string; seq: number; created_at: string; source: string; model: string | null;
  session_id: string | null; command: string | null; category: string; message: string;
  suspected_cause: string | null; status: string; aiqa_task_id: string | null; project: string;
  resolution: string | null; occurrences: number; fingerprint: string | null; last_seen_at: string | null;
};

function rowToPapercut(row: PapercutRow): Papercut {
  return {
    id: row.id, createdAt: row.created_at, source: row.source as PapercutSource,
    model: row.model ?? undefined, sessionId: row.session_id ?? undefined, command: row.command ?? undefined,
    category: row.category as PapercutCategory, message: row.message, suspectedCause: row.suspected_cause ?? undefined,
    status: row.status as PapercutStatus, aiqaTaskId: row.aiqa_task_id ?? undefined, project: row.project,
    resolution: row.resolution ?? undefined, occurrences: row.occurrences,
    lastSeenAt: row.last_seen_at ?? row.created_at,
  };
}

function writePapercutsProjection(papercuts: Papercut[]): void {
  fs.mkdirSync(workspaceRoot(), { recursive: true });
  fs.writeFileSync(papercutsProjectionPath(), renderPapercutsMarkdown(papercuts));
}

function queryPapercutsWith(db: Database, filter: { status?: string; project?: string }): Papercut[] {
  const { sql, params } = whereClause(filter);
  const rows = db.query(`SELECT * FROM papercuts${sql} ORDER BY seq`).all(params) as PapercutRow[];
  return rows.map(rowToPapercut);
}

export function createPapercut(fields: {
  source: PapercutSource;
  model?: string;
  sessionId?: string;
  command?: string;
  category: PapercutCategory;
  message: string;
  suspectedCause?: string;
  project: string;
}): string {
  const safeFields = {
    ...fields,
    model: fields.model === undefined ? undefined : redactString(fields.model),
    sessionId: fields.sessionId === undefined ? undefined : redactString(fields.sessionId),
    command: fields.command === undefined ? undefined : redactString(fields.command),
    message: redactString(fields.message),
    suspectedCause: fields.suspectedCause === undefined ? undefined : redactString(fields.suspectedCause),
    project: redactString(fields.project),
  };
  const db = getDb();
  try {
    const fingerprint = computePapercutFingerprint({ command: safeFields.command, message: safeFields.message });
    const id = allocateWithRetry(db, (): string => {
      // Dedup/rate-limit: an already-open papercut with the same project+fingerprint is treated as
      // a repeat occurrence rather than a new row (mainly for the hook, which can fire the same
      // failing command repeatedly across a session, often with a varying path/pid/timestamp/hash
      // embedded in the message -- see src/core/papercut-fingerprint.ts's normalization). Scoped to
      // `status='open'` on purpose: a new occurrence whose fingerprint matches a RESOLVED or IGNORED
      // papercut does NOT match that row and gets a brand-new row instead -- this never silently
      // reopens a resolved/ignored papercut. The pre-existing test "a different project, a
      // different message, or a non-open matching papercut each get their own new id" asserts
      // exactly this and must keep passing unchanged.
      const existing = db.query(
        "SELECT id FROM papercuts WHERE status='open' AND project=$project AND fingerprint=$fingerprint"
      ).get({ $project: safeFields.project, $fingerprint: fingerprint }) as { id: string } | null;
      if (existing) {
        const now = nowIso();
        db.query("UPDATE papercuts SET occurrences = occurrences + 1, last_seen_at = $now WHERE id = $id")
          .run({ $id: existing.id, $now: now });
        insertEvent(db, "papercut_dedup", null, { id: existing.id, project: safeFields.project });
        return existing.id;
      }
      const { m } = db.query("SELECT COALESCE(MAX(seq),0) AS m FROM papercuts").get() as { m: number };
      const seq = m + 1;
      const newId = `PC-${String(seq).padStart(4, "0")}`;
      const createdAt = nowIso();
      db.query(
        `INSERT INTO papercuts (id,seq,created_at,source,model,session_id,command,category,message,suspected_cause,status,aiqa_task_id,project,resolution,occurrences,fingerprint,last_seen_at)
         VALUES ($id,$seq,$created_at,$source,$model,$session_id,$command,$category,$message,$suspected_cause,'open',NULL,$project,NULL,1,$fingerprint,$created_at)`
      ).run({
        $id: newId, $seq: seq, $created_at: createdAt, $source: safeFields.source, $model: safeFields.model ?? null,
        $session_id: safeFields.sessionId ?? null, $command: safeFields.command ?? null, $category: safeFields.category,
        $message: safeFields.message, $suspected_cause: safeFields.suspectedCause ?? null, $project: safeFields.project,
        $fingerprint: fingerprint,
      });
      insertEvent(db, "papercut_add", null, { id: newId, category: safeFields.category, project: safeFields.project });
      return newId;
    });
    exportProjectionOrWarn(id, () => writePapercutsProjection(queryPapercutsWith(db, {})));
    return id;
  } finally {
    db.close();
  }
}

export function queryPapercuts(filter: { status?: string; project?: string } = {}): Papercut[] {
  const db = getDb();
  try {
    return queryPapercutsWith(db, filter);
  } finally {
    db.close();
  }
}

export function countPapercuts(filter: { status?: string; project?: string } = {}): number {
  const db = getDb();
  try {
    const { sql, params } = whereClause(filter);
    return (db.query(`SELECT COUNT(*) AS n FROM papercuts${sql}`).get(params) as { n: number }).n;
  } finally {
    db.close();
  }
}

export function loadPapercut(id: string): Papercut {
  const db = getDb();
  try {
    const row = db.query("SELECT * FROM papercuts WHERE id=?").get(id) as PapercutRow | null;
    if (!row) throw new Error(`Papercut not found: ${id}`);
    return rowToPapercut(row);
  } finally {
    db.close();
  }
}

export function updatePapercutStatus(
  id: string,
  status: PapercutStatus,
  opts: { aiqaTaskId?: string; resolution?: string; ctx?: RequestContext } = {}
): void {
  const resolution = opts.resolution === undefined ? undefined : redactString(opts.resolution);
  const db = getDb();
  try {
    const tx = db.transaction(() => {
      const info = db.query(
        `UPDATE papercuts SET status=$status, aiqa_task_id=COALESCE($aiqa_task_id, aiqa_task_id), resolution=COALESCE($resolution, resolution) WHERE id=$id`
      ).run({
        $id: id, $status: status, $aiqa_task_id: opts.aiqaTaskId ?? null, $resolution: resolution ?? null,
      });
      if (info.changes === 0) throw new Error(`Papercut not found: ${id}`);
      insertEvent(db, `papercut_${status}`, null, { id, aiqa_task_id: opts.aiqaTaskId, resolution }, opts.ctx);
    });
    tx();
    exportProjectionOrWarn(id, () => writePapercutsProjection(queryPapercutsWith(db, {})));
  } finally {
    db.close();
  }
}

// Promote must be atomic: creating the task and flipping the papercut to promoted happen in ONE
// transaction (unlike runNew + updatePapercutStatus as two separate transactions), so a retry after
// a mid-way failure can never leave a duplicate task behind.
export function promotePapercut(
  papercutId: string,
  taskFields: Omit<TaskData, "id">,
  taskBody: string,
  taskDetail: Record<string, unknown>,
  ctx?: RequestContext
): string {
  const redactedTaskBody = redactString(taskBody);
  const redactedTaskFields = redactValue(taskFields, { keyAware: false });
  const db = getDb();
  try {
    const id = allocateWithRetry(db, (): string => {
      // Same allocator as createTask (allocateTaskId above / db.ts's id_counters, migration 008)
      // -- both paths must share it so a task created via `aiqa new` and one promoted from a
      // papercut never collide on the same next id, and both honor the project's own --prefix.
      const { id: newId, seq } = allocateTaskId(db, taskFields.project);
      db.query(INSERT_TASK).run(taskParams(newId, seq, redactedTaskFields, redactedTaskBody));
      const info = db.query(
        `UPDATE papercuts SET status='promoted', aiqa_task_id=$aiqa_task_id WHERE id=$id`
      ).run({ $id: papercutId, $aiqa_task_id: newId });
      if (info.changes === 0) throw new Error(`Papercut not found: ${papercutId}`);
      insertEvent(db, "new", newId, taskDetail, ctx);
      insertEvent(db, "papercut_promoted", null, { id: papercutId, aiqa_task_id: newId }, ctx);
      return newId;
    });
    exportProjectionOrWarn(id, () => writeTaskProjection({ ...redactedTaskFields, id }, redactedTaskBody));
    exportProjectionOrWarn(id, () => writePapercutsProjection(queryPapercutsWith(db, {})));
    return id;
  } finally {
    db.close();
  }
}

// The per-task content invariants (acceptance criteria fully checked, latest test result a pass,
// regression coverage present if required). Used only by doneProblems below — kept as its own
// function because it needs no db handle, which keeps it easy to unit-test in isolation.
export function doneContentProblems(data: TaskData, body: string, regressionCount: number): string[] {
  const problems: string[] = [];
  const criteria = countChecklist(body, "## Acceptance Criteria");
  // Zero real acceptance-criteria items (an honestly-empty section, or a legacy text-less `- [ ]`
  // ghost line that parseChecklist never counted in the first place) is vacuously satisfied --
  // there is nothing unchecked, so nothing blocks done. Previously `criteria.total === 0` was
  // treated as a hard block with no way to ever clear it (an empty box can never be checked), which
  // permanently stuck untemplated tasks in ready_for_final_review (QA-0858 / PC-0401).
  //
  // EXCEPT at high/regulated risk: there, zero criteria is not "honestly empty", it is a missing
  // assurance -- and the markdown projection is untrusted input (see test/commands/import.test.ts's
  // "sends a hand-edited status: done through the done-gate"), so the criteria SECTION can be made
  // to read as empty by deleting its lines and re-importing. `coerceRisk` turns garbage into
  // "medium", never into the milder "low", so a hand-edited risk field cannot be used to dodge this.
  const risk = coerceRisk(data.risk);
  if (criteria.total === 0 && (risk === "high" || risk === "regulated")) {
    problems.push("no acceptance criteria recorded (required at high/regulated risk)");
  } else if (criteria.checked < criteria.total) {
    problems.push(`acceptance criteria not fully checked (${criteria.checked}/${criteria.total})`);
  }
  // A passing manual-test result can only be REQUIRED for a workflow whose pipeline actually
  // contains `ready_for_manual_test` (today: `development` only, per src/core/workflow.ts's
  // PIPELINES table). Kinds routed to `general`/`communication`/`finance`/`operations` have no
  // manual-test stage in their pipeline -- `aiqa pass`/`aiqa fail` are structurally unreachable
  // for them (see workflow.ts's own comment on that), so a Test Result section can never exist to
  // gate on. Derived from pipelineFor() rather than hardcoding "development" so a workflow that
  // gains a manual-test stage later is covered automatically, with no change needed here.
  //
  // This is the gate that actually lets those non-development kinds (8 of the 11 TASK_KINDS:
  // everything except bug/feature/regression) reach `done` at all -- before this check existed,
  // `latestTestResult(body) !== "pass"` was unconditional, so a kind with no Test Result section
  // could never satisfy it. `workflowFor` falls back to the milder "general" for an unrecognized
  // `data.type`, which would look exploitable here, but `data.type` reaching this function has
  // already been through assertValidKind on every write path (createTask / updateTask /
  // importFromMarkdown / migrateFromMarkdown), so the fallback branch is unreachable in practice.
  if (pipelineFor(workflowFor(data.type)).includes("ready_for_manual_test") && latestTestResult(body) !== "pass") {
    problems.push("latest test result is not a pass");
  }
  if (data.regression_required === "true" && regressionCount === 0) {
    problems.push("regression required but none recorded");
  }
  return problems;
}

// The SINGLE Definition-of-Done gate, shared by runDone (commands/done.ts) and importFromMarkdown's
// done-status handling. This is the one place both call sites feed status transitions to 'done'
// through, so a future gate change (new invariant, changed epic behavior, etc.) can be made here
// once and can never be applied to one call site while missing the other.
//
// It intentionally excludes the status-precondition check: runDone checks
// `status === ready_for_final_review` (the transition guard) itself, while import gates a
// frontmatter that already reads `status: done`. Both share everything below verbatim.
//
// Epic-awareness (QA-0019):
//  1. Open children (any status != 'done') block completion for ANY task, epic or not — a parent
//     cannot be considered done while work underneath it is still open. This check runs before the
//     epic/non-epic split below because it applies unconditionally.
//  2. role='epic' tasks have no content of their own — no acceptance criteria, no manual test runs
//     to check — so the ordinary content checks (doneContentProblems) are skipped entirely for
//     epics. regression_required is the one exception carved back in: if it was explicitly set
//     'true' on the epic itself, that requirement still applies and is not silently skipped.
//  3. hierarchy.ts's validateParentAssignment (QA-0016) already prevents a non-epic task from ever
//     being assigned children (only role='epic' may be a parent), so an ordinary task with children
//     should be structurally unreachable. Treated defensively as an error state (a problem, not a
//     silent pass) in case that invariant is ever bypassed elsewhere (direct DB surgery, a future
//     bug in hierarchy.ts, etc.).
//  4. An epic with zero children is allowed to be marked done. There is no existing product signal
//     either way (checked test/core and the prior doneContentProblems tests: none cover this case);
//     "allow" is the judgment call made here, for the same reason as (2) — a never-populated epic
//     container has no unfinished work of its own to block completion on.
// Phase 6 (docs/architecture/agent-work-ledger-plan.md Section 9): the Definition-of-Done lease
// gate, added alongside independentReviewProblems as another check folded into doneProblems below
// (the ONE shared DoD gate used by runDone AND importFromMarkdown's done-status handling). Blocks
// on ANY active lease, including the caller's own -- release is the explicit "I'm finished" signal,
// per the user's confirmed design decision. This works correctly ONLY because activeLeaseFor uses
// the expiry-aware predicate (FIX B2): an expired, unreclaimed lease must NOT count as active here,
// or `aiqa done` becomes permanently unblockable.
function activeLeaseProblems(db: Database, taskId: string): string[] {
  const lease = activeLeaseFor(db, taskId);
  if (!lease) return [];
  return [`an implementer lease (${lease.id}) is still active until ${lease.expiresAt}; release it (aiqa lease release ${lease.id}) or wait for it to expire`];
}

// Phase 9: the repo-binding gate's problem lines. Deliberately does NOT include
// `unrelatedDirtyFiles` -- that dimension belongs to `require_clean_worktree` (a separate flag with
// a separate escape hatch); folding it in here would make one flag silently enforce two things.
//
// `checked: false` FAILS CLOSED (the F18 precedent): if we cannot even determine which repo the
// caller is in, an "enforce" flag must not pass. FIX 4: the no-repo-declared case gets an
// actionable message rather than echoing the raw reason, because turning this flag on for a
// repo-less task would otherwise brick it with no stated way forward.
function repoBindingProblems(taskId: string, check: RepoBindingCheck): string[] {
  const hint = policyDisableHint(taskId, "enforceRepoBinding");
  if (!check.checked) {
    return [
      `enforce_repo_binding is on for ${taskId} but its repo binding could not be checked (${check.reason}); ` +
        `set --repo on the task or \`aiqa project set --repo\`, or disable this gate with ${hint}`,
    ];
  }
  const problems: string[] = [];
  if (check.repoMismatch) problems.push(`${repoMismatchMessage(taskId, check)} Or disable this gate with ${hint}`);
  if (check.branchMismatch) problems.push(`${branchMismatchMessage(taskId, check)} Or disable this gate with ${hint}`);
  return problems;
}

// Every dirty or untracked file in a repo relative to its own HEAD. Deliberately resolved against
// THE TASK'S repo (resolveTaskRepoRoot), NOT the caller's cwd -- that makes `require_clean_worktree`
// cwd-independent, so `importFromMarkdown` (which has no meaningful cwd of its own) enforces it
// identically to `aiqa done`. changedFilesSince already excludes git-ignored paths, so build output
// can never block completion.
function dirtyWorktreeFiles(repoRoot: string, memo?: ChangedFilesMemo): string[] {
  return changedFilesMemoized(repoRoot, "", memo);
}

// Phase 9 (docs/architecture/agent-work-ledger-plan.md Section 9): the generalized completion policy
// gates, appended to doneProblems() below -- the ONE shared DoD gate, so `aiqa done` and
// `importFromMarkdown`'s done-status handling can never diverge (this is exactly what doneProblems'
// own header comment forbids).
//
// EPIC CARVE-OUT: doneProblems returns early for role==='epic' BEFORE calling this, so none of these
// gates apply to epics. That matches the existing, stated carve-outs for the review gate (FIX F14)
// and the lease gate, and is asserted by a dedicated test rather than left implicit.
//
// Every flag's FALSE path is a strict no-op here: the three dimensions that are stderr warnings in
// src/commands/done.ts today (stale verification runs, scope drift, repo-binding mismatch) keep
// emitting those exact warnings unchanged. That is the backwards-compatibility contract of this
// phase, and it is what makes the all-false LEGACY_POLICY literally today's behavior.
function policyGateProblems(
  db: Database,
  data: TaskData,
  opts: { cwd: string; changedFilesMemo?: ChangedFilesMemo }
): string[] {
  const policy = resolveTaskPolicy(db, data.id);
  const problems: string[] = [];

  // Verification-evidence gates. Both read the same append-only `verification_runs` rows, and
  // NEITHER reads GitHub Actions or any other CI system.
  //
  //  - require_fresh_verification: "no stale NEWEST evidence". Satisfied by ZERO runs.
  //  - require_verification_success: "green evidence exists at HEAD". NOT satisfied by zero runs.
  const runs = policy.requireFreshVerification || policy.requireVerificationSuccess ? listVerificationRuns(data.id) : [];
  // Resolve HEAD once for the whole batch below (both the "newest run" check and the
  // "any green run" scan reuse it) instead of once per isVerificationRunStale call -- but only
  // when there's actually something to check, preserving the function's existing zero-git-calls
  // behavior whenever runs is empty or neither policy flag needs staleness at all.
  const resolvedHead = runs.length > 0 ? taskHeadCommit(data) : null;

  if (policy.requireFreshVerification && runs.length > 0) {
    // Fable FIX 1: check ONLY the NEWEST run (listVerificationRuns is ORDER BY seq -- the INTEGER
    // allocation counter, NOT the TEXT `VR-NNNN` id, whose 4-digit zero-padding stops capping at
    // 10000 and would sort "VR-10000" BEFORE "VR-9999", silently re-arming the permanent-block trap
    // this very fix exists to remove -- so the last element is the newest run). `verification_runs` is
    // append-only and isVerificationRunStale flags ANY run whose commit_hash != current HEAD, so
    // the normal workflow (verify -> commit more -> re-verify) permanently leaves earlier rows
    // stale. A naive "any stale run blocks" rule would make every task whose runs span two or more
    // commits PERMANENTLY uncompletable, uncurable by re-running `aiqa verify` (old rows stay
    // stale) -- and since the `low` tier enables only this flag, low-risk agent tasks would be the
    // worst affected. "Newest run is stale" means exactly the intended thing: evidence exists but
    // predates current HEAD, so re-verify.
    // Only TRUSTED (locally executed) runs count: a remote POST /verifications record carries
    // client-supplied commitHash/exitCode and must not be able to supersede stale trusted evidence.
    const trustedRuns = runs.filter((r) => r.trusted);
    const newest = trustedRuns[trustedRuns.length - 1];
    if (newest && isVerificationRunStale(newest, resolvedHead, data)) {
      problems.push(
        `${data.id}'s newest verification run (${newest.id}) is stale -- recorded against a commit that is no longer HEAD; ` +
          `re-run \`aiqa verify ${data.id} ...\` or disable this gate with ${policyDisableHint(data.id, "requireFreshVerification")}`
      );
    }
  }

  if (policy.requireVerificationSuccess) {
    const green = runs.some((r) => r.trusted && r.exitCode === 0 && !isVerificationRunStale(r, resolvedHead, data));
    if (!green) {
      problems.push(
        `${data.id} has no passing verification run recorded against the current HEAD ` +
          `(${runs.length} run(s) on file); run \`aiqa verify ${data.id} ...\` until it exits 0, or disable this gate with ` +
          policyDisableHint(data.id, "requireVerificationSuccess")
      );
    }
  }

  if (policy.enforceScope) {
    const hint = policyDisableHint(data.id, "enforceScope");
    const scopeCheck = computeScopeCheck(data.id, opts.changedFilesMemo);
    // manifestSet:false -> NO problem. This flag enforces a DECLARED scope; it does not itself
    // require that a manifest exist (`aiqa scope set` is still the operator's choice).
    if (scopeCheck.manifestSet && !scopeCheck.checked) {
      problems.push(
        `enforce_scope is on for ${data.id} but its declared scope could not be checked (${scopeCheck.reason}); disable this gate with ${hint}`
      );
    } else if (scopeCheck.manifestSet && scopeCheck.checked && scopeCheck.outOfScopeFiles.length > 0) {
      problems.push(
        `${scopeCheck.outOfScopeFiles.length} changed file(s) fall outside ${data.id}'s declared change-scope manifest: ` +
          `${scopeCheck.outOfScopeFiles.join(", ")}; update it (\`aiqa scope set ${data.id} ...\`) or disable this gate with ${hint}`
      );
    }
  }

  if (policy.enforceRepoBinding) {
    problems.push(...repoBindingProblems(data.id, checkRepoBinding(data.id, opts.cwd, opts.changedFilesMemo)));
  }

  if (policy.requireCleanWorktree) {
    const hint = policyDisableHint(data.id, "requireCleanWorktree");
    const repoRoot = resolveTaskRepoRoot(data);
    if (!repoRoot) {
      // Fail closed, same reasoning as enforce_repo_binding's checked:false above.
      problems.push(
        `require_clean_worktree is on for ${data.id} but its repo could not be resolved (set --repo on the task or \`aiqa project set --repo\`); ` +
          `disable this gate with ${hint}`
      );
    } else {
      let dirty: string[] | null = null;
      try {
        dirty = dirtyWorktreeFiles(repoRoot, opts.changedFilesMemo);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        problems.push(
          `require_clean_worktree is on for ${data.id} but ${repoRoot}'s worktree could not be inspected (${msg}); disable this gate with ${hint}`
        );
      }
      if (dirty && dirty.length > 0) {
        problems.push(
          `${data.id}'s repo (${repoRoot}) has ${dirty.length} uncommitted/untracked file(s): ${dirty.join(", ")}; ` +
            `commit or stash them, or disable this gate with ${hint}`
        );
      }
    }
  }

  return problems;
}

export function doneProblems(
  db: Database,
  data: TaskData,
  body: string,
  opts?: { reviewStateCache?: Map<string, ReviewedState | null>; cwd?: string; changedFilesMemo?: ChangedFilesMemo }
): string[] {
  const problems: string[] = [];
  const children = db.query("SELECT status FROM tasks WHERE parent_id=?").all(data.id) as { status: string }[];
  const openChildren = children.filter((c) => c.status !== "done").length;
  if (openChildren > 0) {
    problems.push(`${openChildren} of ${children.length} child task(s) are not yet done`);
  }

  const regressionCount = (db.query("SELECT COUNT(*) AS c FROM regressions WHERE task_id=?").get(data.id) as { c: number }).c;

  if (data.role === "epic") {
    if (data.regression_required === "true" && regressionCount === 0) {
      problems.push("regression required but none recorded");
    }
    return problems;
  }

  if (children.length > 0) {
    problems.push(`task ${data.id} has children but role is not "epic" (hierarchy invariant violated)`);
  }

  problems.push(...doneContentProblems(data, body, regressionCount));
  problems.push(...reviewProblems(db, data, opts?.reviewStateCache));
  problems.push(...activeLeaseProblems(db, data.id));
  // Phase 9: appended LAST so the existing gates' messages keep their current ordering.
  problems.push(
    ...policyGateProblems(db, data, {
      cwd: opts?.cwd ?? process.cwd(),
      changedFilesMemo: opts?.changedFilesMemo ?? new Map<string, string[]>(),
    })
  );
  return problems;
}

// Trust-boundary guard for import (bypass vector b): the `## Test Result` section is DB-owned
// history — it is only ever written by `aiqa pass` / `aiqa fail`. A hand-edited projection must
// never be able to forge, alter, or erase it via `aiqa import markdown`. Whatever the imported
// body says about this section is discarded; the DB's own section (possibly none yet) always wins.
export function restoreOwnedSection(importedBody: string, dbBody: string, heading: string): string {
  const dbSection = extractSection(dbBody, heading);
  const importedLines = importedBody.split("\n");

  // Strip EVERY occurrence of the owned heading, not just the first — a hand-edited body can
  // carry a duplicate, forged section (e.g. two "## Test Result" headings), and the last one
  // wins in the web UI's Map-based section parser, so only the DB's single canonical section
  // (re-inserted below) may survive.
  let firstIdx = -1;
  for (let i = 0; i < importedLines.length; ) {
    if (importedLines[i].trim() === heading.trim()) {
      if (firstIdx === -1) firstIdx = i;
      let end = i + 1;
      while (end < importedLines.length && !importedLines[end].trim().startsWith("## ")) end++;
      importedLines.splice(i, end - i);
      continue;
    }
    i++;
  }

  if (dbSection === null) {
    return importedLines.join("\n"); // nothing to restore, forged section(s) already stripped
  }
  if (firstIdx === -1) {
    // Imported body dropped the heading entirely — restore the DB's real history.
    const stripped = importedLines.join("\n");
    const suffix = stripped.endsWith("\n") ? "" : "\n";
    return `${stripped}${suffix}\n${dbSection.join("\n")}\n`;
  }
  importedLines.splice(firstIdx, 0, ...dbSection);
  return importedLines.join("\n");
}

function seqOf(id: string): number {
  const n = parseInt(id.split("-")[1] ?? "", 10);
  if (!Number.isSafeInteger(n)) throw new Error(`Cannot derive sequence from id: ${id}`);
  return n;
}

// An alias must resolve to exactly one task. resolveTaskId prefers canonical ids, so an alias equal to
// ANY task's canonical id is unreachable, and one shared with another task is ambiguous: reject both.
// The alias's number is also reserved in its prefix counter, so the allocator can never later mint
// that value as a canonical id. Call with every task row already present (it queries the table).
export function reserveLegacyAlias(db: Database, taskId: string, alias: string): void {
  if (!isValidTaskId(alias)) throw new Error(`Task ${taskId} has an invalid legacy_id: ${alias}`);
  const clash = db
    .query("SELECT id FROM tasks WHERE id=$alias OR (legacy_id=$alias AND id<>$self) LIMIT 1")
    .get({ $alias: alias, $self: taskId }) as { id: string } | null;
  if (clash) throw new Error(`Task ${taskId} has a legacy_id (${alias}) that collides with task ${clash.id}`);
  raiseIdCounterFloor(db, alias.split("-")[0] ?? "", seqOf(alias));
}

// Markdown-only recovery is an UNVERIFIED mode: the projection carries no zone, review, verification,
// policy or DB-owned Test Result history. `quarantined` counts tasks placed in RECOVERED_ZONE because no
// zone was recoverable; `resetDone` counts tasks that declared done without evidence and were reset to
// backlog (the same reset --force applies to every task). Both keys are present only when non-zero.
// `skipped` lists task files without a valid id (always reported); with --force any such file aborts the
// run before anything is deleted. `backup` is the VACUUM INTO snapshot taken before a forced wipe.
export type MigrateResult = { tasks: number; regressions: number; quarantined?: number; resetDone?: number; skipped?: string[]; backup?: string };

// What a forced migrate would delete and import, for the dry-run summary. Read-only.
export function previewForceMigrate(): { tasks: number; events: number; files: number } {
  const db = getDb();
  try {
    const n = (table: string) => (db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;
    const tDir = tasksDir();
    const files = fs.existsSync(tDir) ? fs.readdirSync(tDir).filter((e) => e.endsWith(".md")).length : 0;
    return { tasks: n("tasks"), events: n("events"), files };
  } finally { db.close(); }
}

export function migrateFromMarkdown(opts: { force?: boolean }): MigrateResult {
  return withMutationLock(() => migrateFromMarkdownLocked(opts));
}

function migrateFromMarkdownLocked(opts: { force?: boolean }): MigrateResult {
  const db = getDb();
  try {
    const tDir = tasksDir();
    const rDir = regressionsDir();
    const taskFiles = fs.existsSync(tDir) ? fs.readdirSync(tDir).filter((e) => e.endsWith(".md")).sort() : [];
    const regFiles = fs.existsSync(rDir) ? fs.readdirSync(rDir).filter((e) => e.endsWith(".md")).sort() : [];
    // Parse every task file before anything is changed: a file without a valid id cannot be imported,
    // and a forced wipe must not run when it would silently lose that task.
    const parsedTasks: { data: Record<string, string>; body: string }[] = [];
    const skipped: string[] = [];
    for (const f of taskFiles) {
      const parsed = parseFrontmatter(fs.readFileSync(path.join(tDir, f), "utf-8"));
      if (!parsed.data.id || !isValidTaskId(parsed.data.id)) skipped.push(f);
      else parsedTasks.push(parsed);
    }
    if (opts.force && skipped.length > 0) {
      throw new Error(`Migration aborted: ${skipped.length} task file(s) have a missing or invalid id and would be lost: ${skipped.join(", ")}. Fix or remove them, then retry.`);
    }
    let backup: string | undefined;
    if (opts.force) {
      // VACUUM INTO is one consistent snapshot of a WAL database and is rejected inside a transaction.
      // The backup holds token hashes and idempotency bodies: keep it out of the git audit log. Its own
      // `.gitignore` (older workspaces have no pattern for it) makes `git add -A` skip the whole folder.
      const backupDir = path.join(path.dirname(dbPath()), "backups");
      fs.mkdirSync(backupDir, { recursive: true });
      fs.writeFileSync(path.join(backupDir, ".gitignore"), "*\n");
      backup = path.join(backupDir, `${path.basename(dbPath())}.bak-migrate-${new Date().toISOString().replace(/[:.]/g, "-")}`);
      db.query("VACUUM INTO ?").run(backup);
    }
    let tasks = 0, regressions = 0;
    let maxRegSeq = 0;
    // tasks.seq is a globally-UNIQUE row-ordering column, decoupled from a task's own id numbering
    // (see allocateTaskId's comment) -- once more than one id prefix exists, two tasks from
    // different projects can legitimately share the same numeric id suffix (AIQA-0001 and
    // TAIL-0001), so seq can no longer be DERIVED from that suffix (the old seqOf(id) below) without
    // colliding. A plain running counter over the already-deterministically-sorted taskFiles list
    // (assigned in the SAME loop that inserts each row) gives every migrated task a fresh,
    // collision-free seq instead.
    let nextTaskSeq = 1;
    // Per-prefix floors for the id_counters row each prefix's OWN numbering resumes from (raised
    // below, once per prefix, from the highest numeric suffix actually seen for that prefix --
    // still seqOf(id), which remains correct for THIS purpose since it reads the id's own suffix,
    // never the row-ordering seq column).
    const maxIdSuffixByPrefix = new Map<string, number>();
    const insertedTaskIds = new Set<string>();
    // Two-pass parent linking (finding: file-listing order is alphabetical by id, not hierarchy
    // order, so a child's file can sort before its parent's file). Pass 1 below inserts every task
    // with parent_id forced NULL regardless of what its frontmatter says, so no insert can ever hit
    // the parent_id FK before every id exists. Pass 2 (after the loop) applies the real parent_id
    // links, validated against the full now-fully-populated task set.
    const parentLinks: { id: string; parentId: string | null }[] = [];
    const aliases: { id: string; legacyId: string }[] = [];
    const declaredDone: { id: string; data: TaskData; body: string }[] = [];
    let quarantined = 0, resetDone = 0;
    db.transaction(() => {
      // Counted inside the write transaction so a concurrent writer cannot slip a task in between.
      const existing = (db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
      if (existing > 0 && !opts.force) {
        throw new Error(`Migration aborted: database already contains ${existing} task(s); pass --force to wipe and reimport`);
      }
      const preservedZones = opts.force
        ? new Map((db.query("SELECT id, zone FROM tasks").all() as Array<{ id: string; zone: string }>).map((row) => [row.id, row.zone]))
        : new Map<string, string>();
      const preservedZoneSet = new Set(preservedZones.values());
      if (opts.force) {
        db.query("DELETE FROM events").run();
        const existingTaskIds = (db.query("SELECT id FROM tasks").all() as Array<{ id: string }>).map((row) => row.id);
        for (const id of existingTaskIds) deleteTaskRows(db, id);
      }
      for (const { data, body } of parsedTasks) {
        const redactedBody = redactString(body);
        // Reuse the ONE legacy-coercion path (defaulting + safe-integer priority parse) so a
        // hand-corrupted `priority: 1e+21` throws here exactly as readTask would, never silently
        // becoming 1. regression_required is normalized to the CHECK-legal 'true'/'false'; missing
        // type/status stay "" and are rejected by assertValidKindAndStatus below (the schema CHECK
        // that used to catch them is gone as of Phase 10).
        const coerced = coerceTaskData(data);
        const fields = {
          ...coerced,
          status: opts.force ? "backlog" : coerced.status,
          regression_required: data.regression_required === "true" ? "true" : "false",
        };
        // Phase 10: an EXPLICIT REJECTION, never a fallback. workflowFor()'s "unknown kind ->
        // general" behavior exists for ROUTING already-stored rows only; if migrate leaned on it, a
        // typo'd kind like `type: buf` combined with `backlog` (which IS in the general pipeline)
        // would silently persist a corrupt kind that nothing downstream ever flags. This throw
        // aborts the WHOLE migration transaction, leaving the database exactly as it was.
        assertValidKindAndStatus(data.id, fields.type, fields.status);
        parentLinks.push({ id: data.id, parentId: fields.parent_id ?? null });
        const redactedFields = redactValue({ ...fields, parent_id: null }, { keyAware: false });
        const preservedZone = preservedZones.get(data.id);
        if (preservedZone === undefined) quarantined++;
        const zone = preservedZone ?? RECOVERED_ZONE;
        assertValidZone(data.id, zone, preservedZoneSet);
        const taskSeq = nextTaskSeq++;
        const legacyId = data.legacy_id && data.legacy_id.trim() ? data.legacy_id.trim() : null;
        // Explicit rejection, never a fallback (same posture as assertValidKindAndStatus above): a
        // hand-corrupted legacy_id is untrusted markdown input landing in a UNIQUE-indexed column,
        // so it's validated the same way data.id already is a few lines up. Throws to abort the
        // WHOLE migration transaction, leaving the database exactly as it was.
        if (legacyId && !isValidTaskId(legacyId)) throw new Error(`Task ${data.id} has an invalid legacy_id: ${legacyId}`);
        db.query(INSERT_TASK).run(taskParams(data.id, taskSeq, redactedFields, redactedBody, zone, legacyId));
        tasks++;
        insertedTaskIds.add(data.id);
        if (legacyId) aliases.push({ id: data.id, legacyId });
        if (fields.status === "done") declaredDone.push({ id: data.id, data: { ...redactedFields, id: data.id } as TaskData, body: redactedBody });
        const prefix = data.id.split("-")[0] ?? "";
        const idSuffix = seqOf(data.id);
        if (idSuffix > (maxIdSuffixByPrefix.get(prefix) ?? 0)) maxIdSuffixByPrefix.set(prefix, idSuffix);
      }
      for (const f of regFiles) {
        const { data, body } = parseFrontmatter(fs.readFileSync(path.join(rDir, f), "utf-8"));
        if (!data.id || !/^REG-\d{4,}$/.test(data.id)) continue;
        // A regression whose task_id is missing or doesn't refer to a task actually inserted above
        // (e.g. the task file was itself skipped as malformed) would violate the FK constraint on
        // regressions.task_id and abort/roll back the WHOLE migration (this loop isn't individually
        // guarded like the malformed-task-file skip above). Skip it instead, same as a malformed task.
        if (!data.task_id || !insertedTaskIds.has(data.task_id)) {
          console.warn(`Skipping regression ${data.id}: task_id ${data.task_id || "(missing)"} not found among migrated tasks`);
          continue;
        }
        const redactedRegressionBody = redactString(body);
        const regSeq = seqOf(data.id);
        db.query(`INSERT INTO regressions (id,seq,task_id,mode,command,expected,title,body,created_at)
          VALUES ($id,$seq,$task_id,$mode,$command,$expected,$title,$body,$created_at)`).run({
          $id: data.id, $seq: regSeq, $task_id: data.task_id || "", $mode: data.mode || "manual",
          $command: redactString(data.command || ""), $expected: redactString(data.expected || ""),
          $title: titleOf(redactedRegressionBody), $body: redactedRegressionBody, $created_at: data.created_at || "",
        });
        regressions++;
        if (regSeq > maxRegSeq) maxRegSeq = regSeq;
      }
      // Aliases are checked once every canonical id exists, so file order cannot hide a collision.
      for (const a of aliases) reserveLegacyAlias(db, a.id, a.legacyId);
      // Pass 2: every task row now exists, so parent_id links can be validated and applied without
      // risking an FK failure or a validation false-negative caused by file ordering.
      for (const link of parentLinks) {
        if (!link.parentId) continue;
        if (!insertedTaskIds.has(link.parentId)) {
          throw new Error(`Task ${link.id} references parent ${link.parentId}, which does not exist among migrated tasks`);
        }
        const refs = db.query("SELECT id, role, parent_id FROM tasks").all() as HierarchyTaskRef[];
        validateParentAssignment(link.id, link.parentId, refs);
        // Bump-only (no CAS -- these are freshly inserted rows in this same transaction; out of
        // scope for phase 4, see plan doc Section 9).
        db.query("UPDATE tasks SET parent_id=$parent_id, version = version + 1 WHERE id=$id")
          .run({ $parent_id: link.parentId, $id: link.id });
      }
      // A declared-done task is gated like `import markdown`: its DB-owned `## Test Result` is discarded
      // (a fresh database has no history to restore), then the shared Definition-of-Done gate runs. Failing
      // tasks get the reset --force applies to every task: status backlog. Needs every task, child and
      // regression row in place, so it runs after the parent links.
      for (const done of declaredDone) {
        const blankedBody = restoreOwnedSection(done.body, "", "## Test Result");
        const problems = doneProblems(db, done.data, blankedBody);
        if (problems.length === 0 && blankedBody === done.body) continue;
        db.query("UPDATE tasks SET body=$body, status=$status, version = version + 1 WHERE id=$id")
          .run({ $body: blankedBody, $status: problems.length > 0 ? "backlog" : "done", $id: done.id });
        if (problems.length > 0) resetDone++;
      }
      // Re-imported tasks/regressions keep their ORIGINAL ids (seqOf(id) above, never a freshly
      // allocated one), so the durable id_counters row for each prefix can be left stale below the
      // highest id just re-imported if this is skipped -- the very hole this whole task exists to
      // close (delete -> prune -> wipe events via a forced migrate -> re-mint an id already handed
      // out). raiseIdCounterFloor only ever raises, never lowers, so a migrate that reimports
      // FEWER tasks than a prior run (e.g. `aiqa new` created some after the last export) cannot
      // regress the counter either. One call per prefix actually seen among the migrated tasks
      // (not just "QA") -- migration 009's per-project prefixes each need their own floor raised.
      for (const [prefix, maxSuffix] of maxIdSuffixByPrefix) raiseIdCounterFloor(db, prefix, maxSuffix);
      raiseIdCounterFloor(db, "QA", nextTaskSeq - 1);
      raiseIdCounterFloor(db, "REG", maxRegSeq);
      insertEvent(db, "migrate", null, { tasks, regressions });
    }).immediate();
    return {
      tasks, regressions,
      ...(quarantined > 0 ? { quarantined } : {}), ...(resetDone > 0 ? { resetDone } : {}),
      ...(skipped.length > 0 ? { skipped } : {}), ...(backup ? { backup } : {}),
    };
  } finally { db.close(); }
}

export function exportAllProjections(): { tasks: number; regressions: number; papercuts: number } {
  const db = getDb();
  try {
    const trows = db.query("SELECT * FROM tasks").all() as TaskRow[];
    for (const r of trows) writeTaskProjection(rowToTask(r), r.body);
    const rrows = db.query("SELECT * FROM regressions").all() as { id: string; task_id: string; mode: string; command: string; expected: string; title: string; body: string; created_at: string }[];
    fs.mkdirSync(regressionsDir(), { recursive: true });
    for (const r of rrows) {
      fs.writeFileSync(path.join(regressionsDir(), `${r.id}.md`), serializeFrontmatter(
        { id: r.id, task_id: r.task_id, mode: r.mode, command: r.command, expected: r.expected, created_at: r.created_at }, r.body));
    }
    const papercuts = queryPapercutsWith(db, {});
    writePapercutsProjection(papercuts);
    return { tasks: trows.length, regressions: rrows.length, papercuts: papercuts.length };
  } finally { db.close(); }
}

// Loose toward "stale" (re-export when in doubt), never toward "fresh" (skip is only safe when we
// are SURE the on-disk file already reflects this row): a missing file, a stat() failure for any
// other reason, or an unparseable timestamp all fall through to "stale". TOLERANCE_MS absorbs
// clock/fs mtime-resolution skew between the DB write and the projection write that produced the
// still-fresh file; it must stay small enough that a genuinely stale row (fs mtime older than the
// row's real updated_at by more than filesystem noise) is never mistaken for fresh.
const STALE_TOLERANCE_MS = 500;

function isProjectionFresh(filePath: string, sourceIso: string): boolean {
  let mtimeMs: number;
  try {
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch {
    return false; // missing file (or any other stat failure) -> stale
  }
  const sourceMs = Date.parse(sourceIso);
  if (Number.isNaN(sourceMs)) return false; // unparseable timestamp -> stale
  return mtimeMs >= sourceMs - STALE_TOLERANCE_MS;
}

// Staleness-gated sibling of exportAllProjections, used by autoCommit's per-write healing pass
// (src/core/git.ts) instead of the unconditional full rebuild above. A crash-left-stale projection
// always has a DB updated_at/created_at newer than its file's mtime (the crash happened between the
// DB commit and the projection write), so it is always picked up here -- the same healing guarantee
// exportAllProjections provides, at the cost of only the rows that actually need rewriting.
export function exportStaleProjections(): { tasks: number; regressions: number; papercuts: number } {
  const db = getDb();
  try {
    const taskStamps = db.query("SELECT id, updated_at FROM tasks").all() as { id: string; updated_at: string }[];
    const staleTaskIds = taskStamps
      .filter((t) => !isProjectionFresh(taskFilePath(t.id), t.updated_at))
      .map((t) => t.id);
    let tasksWritten = 0;
    if (staleTaskIds.length > 0) {
      const placeholders = staleTaskIds.map(() => "?").join(",");
      const trows = db.query(`SELECT * FROM tasks WHERE id IN (${placeholders})`).all(...staleTaskIds) as TaskRow[];
      for (const r of trows) writeTaskProjection(rowToTask(r), r.body);
      tasksWritten = trows.length;
    }

    const regStamps = db.query("SELECT id, created_at FROM regressions").all() as { id: string; created_at: string }[];
    const staleRegIds = regStamps
      .filter((r) => !isProjectionFresh(path.join(regressionsDir(), `${r.id}.md`), r.created_at))
      .map((r) => r.id);
    let regressionsWritten = 0;
    if (staleRegIds.length > 0) {
      fs.mkdirSync(regressionsDir(), { recursive: true });
      const placeholders = staleRegIds.map(() => "?").join(",");
      const rrows = db.query(`SELECT * FROM regressions WHERE id IN (${placeholders})`).all(...staleRegIds) as {
        id: string; task_id: string; mode: string; command: string; expected: string; title: string; body: string; created_at: string;
      }[];
      for (const r of rrows) {
        fs.writeFileSync(path.join(regressionsDir(), `${r.id}.md`), serializeFrontmatter(
          { id: r.id, task_id: r.task_id, mode: r.mode, command: r.command, expected: r.expected, created_at: r.created_at }, r.body));
      }
      regressionsWritten = rrows.length;
    }

    const papercuts = queryPapercutsWith(db, {});
    writePapercutsProjection(papercuts);
    return { tasks: tasksWritten, regressions: regressionsWritten, papercuts: papercuts.length };
  } finally { db.close(); }
}

export function importFromMarkdown(onlyId?: string): { updated: number; skipped: number } {
  const db = getDb();
  try {
    const tDir = tasksDir();
    // Finding 7: when scoped to a single id (e.g. `git restore <id>`), read ONLY that file so an
    // unrelated uncommitted edit to another task's projection can never be imported as a side effect.
    const files = onlyId
      ? (fs.existsSync(path.join(tDir, `${onlyId}.md`)) ? [`${onlyId}.md`] : [])
      : (fs.existsSync(tDir) ? fs.readdirSync(tDir).filter((e) => e.endsWith(".md")).sort() : []);
    let updated = 0, skipped = 0;
    // Snapshot the full current task set ONCE, before any of this import's updates are applied, so
    // a hand-edited parent_id is validated against the hierarchy as it actually stands in the DB —
    // never silently accepted just because it appears in trusted-looking frontmatter.
    const currentRefs = db.query("SELECT id, role, parent_id FROM tasks").all() as HierarchyTaskRef[];
    // Phase 8 (FIX F12): tasks imported from one project typically share a repo -- memoize
    // currentReviewedState() per repoRoot for the duration of this one importFromMarkdown call so
    // a project with many `status: done` tasks doesn't run 2-3 git subprocesses per task
    // unnecessarily. reviewProblems (called via doneProblems below) never throws on a git
    // failure -- it always turns that into a problem string -- so this cache can't let an
    // escaping throw abort the whole import transaction either.
    const reviewStateCache = new Map<string, ReviewedState | null>();
    db.transaction(() => {
      for (const f of files) {
        const { data, body } = parseFrontmatter(fs.readFileSync(path.join(tDir, f), "utf-8"));
        if (!data.id) { skipped++; continue; }
        // The file name is the id the caller selected (or the projection's canonical name); the
        // UPDATE below keys on the frontmatter id, so a mismatch would rewrite a DIFFERENT task.
        if (String(data.id) !== f.slice(0, -".md".length)) {
          throw new Error(`Projection ${f} declares id ${String(data.id)}, which does not match its file name`);
        }
        // Finding 4: reuse the ONE coercion path (defaulting + safe-integer priority parse), so a
        // hand-corrupted `priority: 1e+21` throws here exactly as readTask would, never becoming 1.
        const coerced = coerceTaskData(data);
        const safeData = redactValue(coerced, { keyAware: false }) as TaskData;
        const existingRow = db.query("SELECT status, regression_required, body, role, parent_id FROM tasks WHERE id=?").get(coerced.id) as
          { status: string; regression_required: string; body: string; role: string; parent_id: string | null } | null;
        if (!existingRow) { skipped++; continue; } // unknown ids are skipped; use `db migrate` to add tasks
        // Phase 10: an EXPLICIT REJECTION, never a fallback. A projection file is hand-editable,
        // untrusted input, and workflowFor()'s "unknown kind -> general" behavior is for ROUTING
        // already-stored rows ONLY. If import fell back to `general`, a typo'd kind like
        // `type: buf` combined with `backlog` (which IS a member of the general pipeline) would
        // SILENTLY persist a corrupt kind. Throwing here aborts the WHOLE import transaction, so the
        // database is left exactly as it was -- the same treatment a bad parent_id already gets.
        assertValidKindAndStatus(coerced.id, coerced.type, coerced.status);
        if (safeData.role !== existingRow.role) throw new Error(`Cannot change role of ${safeData.id} through import`);
        if (existingRow.status !== safeData.status) {
          const leaseProblems = leaseTransitionProblems(db, safeData.id, existingRow.status, safeData.status, {});
          if (leaseProblems.length) throw new Error(leaseProblems.join("; "));
        }
        // Phase 10 (commit 3): this call is membership-only (assertValidKindAndStatus), and
        // DELIBERATELY does NOT also run assertTransition/the workflow edge-graph check that
        // updateTask() enforces on every other write path. A hand-edited markdown projection is a
        // legitimate way to correct a task's status out of band (e.g. an operator fixing a
        // mis-recorded state after restoring from git) -- forcing every such edit to also be a
        // legal graph EDGE from whatever the DB currently holds would turn routine projection
        // repair into a puzzle. Membership (is this status even valid for this kind) still fully
        // applies; only the FROM-status-specific edge restriction is exempted, and only here.
        // Reject (abort the whole import transaction), never silently accept, an invalid or
        // cycle-forming hand-edited parent_id — validated against the full current task set.
        if (safeData.parent_id) {
          validateParentAssignment(safeData.id, safeData.parent_id, currentRefs);
          if (safeData.parent_id !== existingRow.parent_id) assertParentNotDone(db, safeData.parent_id);
        }
        // Trust-boundary guard (bypass vector a): regression_required is a one-way ratchet through
        // import. A hand-edited projection can raise it (false -> true) but can never lower it
        // (true -> false) — once the DB says regression coverage is required, only `aiqa done`'s
        // own content gate (which checks the real `regressions` table) decides whether that's met.
        const regressionRequired = existingRow.regression_required === "true" || safeData.regression_required === "true"
          ? "true" : "false";
        // Trust-boundary guard (bypass vector b): the `## Test Result` section is DB-owned — it is
        // only ever written by `aiqa pass` / `aiqa fail`. Discard whatever the imported body claims
        // for that section and restore the DB's own history, so a forged `Result: pass` (or checked
        // AC boxes riding alongside it) can never substitute for a real pass/fail invocation.
        const importedBody = redactString(restoreOwnedSection(body, existingRow.body, "## Test Result"));
        // Fix 2 (B4): mirror migrateFromMarkdown's own legacy_id parsing (trim, null if empty/absent)
        // so re-importing a projection can restore an alias instead of silently dropping it.
        const legacyId = data.legacy_id && data.legacy_id.trim() ? data.legacy_id.trim() : null;
        if (legacyId) reserveLegacyAlias(db, coerced.id, legacyId);
        // Finding 1: a hand-edited projection is untrusted input. If it carries status: done, re-run
        // the SAME Definition-of-Done gate `aiqa done` enforces (doneProblems, shared with runDone)
        // against the imported data; throw (aborting the whole import transaction) if unsatisfied,
        // so import can never reach done behind the gate — including the epic-aware child/regression
        // rules, not just the plain content checks.
        if (safeData.status === "done") {
          const problems = doneProblems(
            db,
            { ...safeData, regression_required: regressionRequired, role: safeData.role ?? "task" },
            importedBody,
            { reviewStateCache }
          );
          if (problems.length > 0) throw new Error(`Cannot import ${safeData.id} as done:\n- ${problems.join("\n- ")}`);
        }
        // Import deliberately excludes `done` from the command-owned fence because it already runs
        // doneProblems above; `aiqa move` does not run that gate, so its fence keeps all three statuses.
        const forbiddenCommand = safeData.status === "manual_test_failed" || safeData.status === "needs_regression"
          ? MOVE_FORBIDDEN_TARGETS[safeData.status]
          : undefined;
        if (existingRow.status !== safeData.status && forbiddenCommand) {
          throw new Error(
            `Cannot import ${safeData.id} into command-owned status "${safeData.status}"; use ${forbiddenCommand}`
          );
        }
        // Bump-only (no CAS -- the SELECT above (existingRow) and this UPDATE run in the same
        // transaction on the same connection, so a CAS predicate could never fire here anyway).
        // `version` always comes from the DB row read (existingRow's caller context), never from
        // the imported markdown file: markdown is hand-editable untrusted input, and accepting a
        // forged `version` field from it would defeat the whole point of CAS.
        db.query(
          `UPDATE tasks SET type=$type, project=$project, status=$status, risk=$risk, priority=$priority,
           repo=$repo, branch=$branch, "commit"=$commit, pr=$pr, linear_id=$linear_id, github_issue=$github_issue,
           regression_required=$regression_required, updated_at=$updated_at, body=$body,
           parent_id=$parent_id, role=$role, legacy_id=$legacy_id, version = version + 1 WHERE id=$id`
        ).run({
          $id: coerced.id, $type: safeData.type, $project: safeData.project, $status: safeData.status,
          $risk: safeData.risk, $priority: safeData.priority, $repo: safeData.repo, $branch: safeData.branch,
          $commit: safeData.commit, $pr: safeData.pr, $linear_id: safeData.linear_id, $github_issue: safeData.github_issue,
          $regression_required: regressionRequired,
          $updated_at: nowIso(), $body: importedBody,
          $parent_id: safeData.parent_id ?? null, $role: safeData.role ?? "task", $legacy_id: legacyId,
        });
        updated++;
      }
      insertEvent(db, "import", null, { updated, skipped });
    })();
    return { updated, skipped };
  } finally { db.close(); }
}

export function runDoctor(): { ok: boolean; problems: string[] } {
  const db = getDb();
  try {
    const problems: string[] = [];
    const integrity = db.query("PRAGMA integrity_check").all() as { integrity_check: string }[];
    for (const r of integrity) if (r.integrity_check !== "ok") problems.push(`integrity: ${r.integrity_check}`);
    const fk = db.query("PRAGMA foreign_key_check").all() as { table: string; rowid: number }[];
    for (const r of fk) problems.push(`foreign key violation in ${r.table} (rowid ${r.rowid})`);
    const orphans = db.query("SELECT id FROM regressions WHERE task_id NOT IN (SELECT id FROM tasks)").all() as { id: string }[];
    for (const o of orphans) problems.push(`orphan regression ${o.id}`);
    const rows = db.query("SELECT * FROM tasks").all() as TaskRow[];
    for (const r of rows) {
      const expected = renderTaskMarkdown(rowToTask(r), r.body);
      const file = taskFilePath(r.id);
      if (!fs.existsSync(file)) problems.push(`missing projection for ${r.id}`);
      else if (fs.readFileSync(file, "utf-8") !== expected) problems.push(`projection drift for ${r.id} (run: aiqa export markdown)`);
    }
    const papercuts = queryPapercutsWith(db, {});
    const papercutsFile = papercutsProjectionPath();
    // Unlike tasks (which always have a projection written per-row on create), an empty workspace
    // never writes PAPERCUTS.md — so only require it to exist once at least one papercut has been
    // logged; otherwise fall through to the drift check whenever the file does exist.
    if (papercuts.length > 0 && !fs.existsSync(papercutsFile)) problems.push("missing papercuts projection");
    else if (fs.existsSync(papercutsFile) && fs.readFileSync(papercutsFile, "utf-8") !== renderPapercutsMarkdown(papercuts)) {
      problems.push("papercuts projection drift (run: aiqa export markdown)");
    }
    return { ok: problems.length === 0, problems };
  } finally { db.close(); }
}

// Shared LIKE-clause builder for searchTasks/searchTasksWithBody -- escapes LIKE wildcards (%, _)
// and the escape character itself so a literal search for "%" or "_" doesn't match every row.
// Note: the body/project LIKE '%term%' scan is a leading-wildcard scan that idx_tasks_project
// (db.ts) cannot accelerate — only the optional equality `project=$project` filter benefits from
// that index. See db.ts's SCHEMA comment for why FTS5 isn't used here yet.
function searchWhereAndParams(term: string, filters: { project?: string; excludeClosed?: boolean }): { where: string; params: Record<string, string> } {
  if (!term.trim()) throw new Error("Search term is required");
  const escaped = term.replace(/[\\%_]/g, (c) => `\\${c}`);
  const like = `%${escaped}%`;
  // The task title lives inside the body (as the `# <title>` line), so a body match already covers
  // a title match — there is no separate `title` column on tasks to search.
  const projectClause = filters.project ? " AND project=$project" : "";
  const closedClause = filters.excludeClosed ? ` AND status NOT IN ($closedDone, $closedArchived)` : "";
  const params: Record<string, string> = {
    ...(filters.project ? { $project: filters.project } : {}),
    ...(filters.excludeClosed ? { $closedDone: CLOSED_STATUSES[0], $closedArchived: CLOSED_STATUSES[1] } : {}),
    $like: like,
  };
  return { where: `(body LIKE $like ESCAPE '\\' OR project LIKE $like ESCAPE '\\')${projectClause}${closedClause}`, params };
}

// `aiqa search`'s backing lookup. By default it hides closed (done/archived) tasks — the search
// surface exists so agents find ACTIONABLE work, and closed tickets used to crowd out open ones
// (searching a template word like "regression" returned every ticket ever filed). `includeClosed`
// restores the old full-table behavior; ranking open-first then happens in runSearch, not here.
export function searchTasks(term: string, filters: { project?: string; includeClosed?: boolean } = {}): TaskData[] {
  const db = getDb();
  try {
    const { where, params } = searchWhereAndParams(term, {
      project: filters.project,
      excludeClosed: filters.includeClosed ? undefined : true,
    });
    const rows = db.query(`SELECT ${TASK_COLUMNS_NO_BODY} FROM tasks WHERE ${where}`).all(params) as TaskRow[];
    return sortTasksByPriority(rows.map(rowToTask));
  } finally { db.close(); }
}

// Body-bearing variant of searchTasks, for getSearch() (api.ts), which needs each hit's body to
// derive both its title (titleOf) and a bounded match snippet without a second O(all tasks)
// taskSummaries() pass. Mirrors queryTasksWithBody's shape/sort precedent.
export function searchTasksWithBody(term: string, filters: { project?: string } = {}): { data: TaskData; body: string }[] {
  const db = getDb();
  try {
    const { where, params } = searchWhereAndParams(term, filters);
    return sortedWithBody(db.query(`SELECT * FROM tasks WHERE ${where}`).all(params) as TaskRow[]);
  } finally { db.close(); }
}

export type TaskSummary = TaskData & { title: string; childProgress: { done: number; total: number } | null; blocked: boolean };

// Shared by taskSummaries() and getSearch() (api.ts, via progressAndBlocked() below): two cheap
// aggregate queries (no body, no per-row cost) that always scan the FULL tasks table regardless of
// any caller-side filter — a parent's rollup must reflect its full child set (matching
// childProgress()'s own semantics), and "blocked" is a global fact about a task's dependencies, not
// something a search/board filter should narrow.
function computeProgressAndBlocked(db: Database): { progressByParent: Map<string, { done: number; total: number }>; blockedIds: Set<string> } {
  const rows = db.query(
    `SELECT parent_id, COUNT(*) AS total, SUM(CASE WHEN status='done' THEN 1 ELSE 0 END) AS done
     FROM tasks WHERE parent_id IS NOT NULL GROUP BY parent_id`
  ).all() as { parent_id: string; total: number; done: number | null }[];
  const progressByParent = new Map(rows.map((r) => [r.parent_id, { done: r.done ?? 0, total: r.total }]));

  // Single aggregate query for every blocked task (not one blockingDependencies() call per row):
  // a task is blocked if ANY of its dependencies hasn't reached 'done' yet.
  const blockedRows = db.query(
    `SELECT DISTINCT d.task_id AS task_id
     FROM task_dependencies d JOIN tasks t ON t.id = d.depends_on_id
     WHERE t.status != 'done'`
  ).all() as { task_id: string }[];
  const blockedIds = new Set(blockedRows.map((r) => r.task_id));
  return { progressByParent, blockedIds };
}

// Exported standalone accessor for callers (getSearch in api.ts) that need childProgress/blocked
// without also pulling in queryTasksWithBody's full-table body fetch that taskSummaries() does.
export function progressAndBlocked(): { progressByParent: Map<string, { done: number; total: number }>; blockedIds: Set<string> } {
  const db = getDb();
  try {
    return computeProgressAndBlocked(db);
  } finally { db.close(); }
}

export function taskSummaries(filters: StoreReadFilters = {}): TaskSummary[] {
  const items = queryTasksWithBody(filters);
  // Single aggregate query for ALL parents' child progress (not one per task) — GROUP BY parent_id
  // over the whole tasks table, then looked up by id from a Map. Filters (status/project) apply only
  // to which tasks are returned as summaries, not to which children count toward a parent's progress:
  // a parent's rollup always reflects its full child set, matching childProgress()'s own semantics.
  const db = getDb();
  let progressByParent: Map<string, { done: number; total: number }>;
  let blockedIds: Set<string>;
  try {
    ({ progressByParent, blockedIds } = computeProgressAndBlocked(db));
  } finally {
    db.close();
  }
  return items.map(({ data, body }) => ({
    ...data,
    title: titleOf(body),
    childProgress: progressByParent.get(data.id) ?? null,
    blocked: blockedIds.has(data.id),
  }));
}

export type ClosedTaskInfo = { id: string; title: string; status: string; closedAt: string | null };

// AIQA-0137: how old an OPEN task must be (created_at) before stats' staleOpenCount counts it.
// Documented in the `aiqa stats` usage line; deliberately conservative so "stale" means "nobody
// looked at this for three weeks", not "a few quiet days".
export const STALE_OPEN_THRESHOLD_DAYS = 21;

// AIQA-0137: derive WHEN a task reached its terminal status. Source of truth chosen: the events
// table (insertEvent) — every production closure passes through updateTask, which logs either a
// `move` event with detail.to ("done"/"archived") or a dedicated `done` event (runDone); the
// body's "## History" section is the same fact mirrored for humans and is used only as a fallback
// for tasks whose events are gone (e.g. rebuilt DBs after `aiqa import`). updated_at is
// deliberately NOT used: any later edit (comment, link, re-export) bumps it and would present a
// long-closed ticket as recently closed.
function closedAtFromEvents(db: Database, taskId: string): string | null {
  const rows = db
    .query("SELECT at, command, detail FROM events WHERE task_id=$id AND command IN ('move','done') ORDER BY id DESC")
    .all({ $id: taskId }) as { at: string; command: string; detail: string }[];
  for (const row of rows) {
    if (row.command === "done") return row.at;
    try {
      const detail = JSON.parse(row.detail) as { to?: unknown; from?: unknown };
      if (detail.to !== "done" && detail.to !== "archived") continue;
      // Oracle F10: updateTask permits identity transitions, so a move archived→archived still
      // writes a 'move' event with to:"archived" — NOT a new closure. Only a genuine transition
      // INTO the terminal set counts; legacy details without 'from' keep the old interpretation.
      if (typeof detail.from === "string" && detail.from === detail.to) continue;
      return row.at;
    } catch { /* unparsable legacy detail: keep scanning older events */ }
  }
  return null;
}

// Fallback for tasks with no closure event (imported/hand-built history): the NEWEST History
// entry recording arrival at a terminal status ("...: done", "...: moved to done/archived [..."
// "(forced)"]") — sections are newest-first, so the first match wins.
function closedAtFromBody(body: string): string | null {
  const lines = extractSection(body, "## History");
  if (!lines) return null;
  for (const line of lines) {
    const m = line.trim().match(/^- (\S+?): (done|moved to (?:done|archived)(?: \(forced\))?)$/);
    if (m) return m[1];
  }
  return null;
}

// All closed (done/archived) tasks of the scope with their derived closure timestamp (null when
// neither the events table nor the body's History records one). Used by `aiqa recent --closed`,
// stats' closedLast14Days, and dup-report's escape-rate window.
export function closedTasksWithClosures(filters: { project?: string } = {}): ClosedTaskInfo[] {
  const items = queryTasksWithBody(filters).filter(({ data }) => isClosedStatus(data.status));
  if (items.length === 0) return [];
  const db = getDb();
  try {
    return items.map(({ data, body }) => ({
      id: data.id,
      title: titleOf(body),
      status: data.status,
      closedAt: closedAtFromEvents(db, data.id) ?? closedAtFromBody(body),
    }));
  } finally {
    db.close();
  }
}

export function computeStats(filters: { project?: string } = {}): {
  total: number;
  byStatus: [string, number][];
  byProject: [string, number][];
  regressions: number;
  byProjectStatus: [string, [string, number][]][];
  attention: [string, number][];
  // AIQA-0137 health counters (additive): every pre-existing value is computed exactly as before.
  openCount: number;
  staleOpenCount: number;
  closedLast14Days: number;
  staleOpenThresholdDays: number;
} {
  const db = getDb();
  try {
    const { sql, params } = whereClause(filters);
    const total = (db.query(`SELECT COUNT(*) AS c FROM tasks${sql}`).get(params) as { c: number }).c;
    // One grouped scan over the filtered rows yields every per-status, per-project, and
    // cross-tab count below — byStatus/byProject/byProjectStatus/attention are all folded out of
    // these cells rather than issuing a separate aggregate query per breakdown.
    const cells = db.query(`SELECT project, status, COUNT(*) AS c FROM tasks${sql} GROUP BY project, status`).all(params) as { project: string; status: string; c: number }[];
    // Regressions carry no project of their own — join to tasks to honor the project filter.
    const regressions = filters.project
      ? (db.query(
          "SELECT COUNT(*) AS c FROM regressions r JOIN tasks t ON t.id = r.task_id WHERE t.project=$project"
        ).get({ $project: filters.project }) as { c: number }).c
      : (db.query("SELECT COUNT(*) AS c FROM regressions").get() as { c: number }).c;

    const statusTotals = new Map<string, number>();
    const projectTotals = new Map<string, number>();
    const attentionTotals = new Map<string, number>();
    const attentionSet = new Set<string>(ATTENTION_STATUSES);
    for (const { project, status, c } of cells) {
      statusTotals.set(status, (statusTotals.get(status) ?? 0) + c);
      projectTotals.set(project, (projectTotals.get(project) ?? 0) + c);
      if (attentionSet.has(status)) attentionTotals.set(project, (attentionTotals.get(project) ?? 0) + c);
    }

    const byStatus: [string, number][] = STATUSES
      .map((s): [string, number] => [s, statusTotals.get(s) ?? 0])
      .filter(([, c]) => c > 0);
    const byProject: [string, number][] = [...projectTotals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([p, c]): [string, number] => [p, c]);

    // Cross-tab: projects ordered by their total desc then name; within each project, statuses in
    // canonical STATUSES order, only cells with count > 0.
    const byProjectStatus: [string, [string, number][]][] = [...projectTotals.keys()]
      .sort((a, b) => (projectTotals.get(b)! - projectTotals.get(a)!) || a.localeCompare(b))
      .map((project): [string, [string, number][]] => {
        const counts = STATUSES
          .map((s): [string, number] => [s, cells.find((r) => r.project === project && r.status === s)?.c ?? 0])
          .filter(([, c]) => c > 0);
        return [project, counts];
      });

    // Per project: open tasks in an ATTENTION status, count desc then name, only projects with any.
    const attention: [string, number][] = [...attentionTotals.entries()]
      .filter(([, c]) => c > 0)
      .sort(([an, ac], [bn, bc]) => (bc - ac) || an.localeCompare(bn))
      .map(([p, c]): [string, number] => [p, c]);

    // AIQA-0137 health counters (computed from the same filtered scope as everything above).
    // Every current value is appended; none of the pre-existing values above change.
    const closedCount = cells.filter((r) => isClosedStatus(r.status)).reduce((sum, r) => sum + r.c, 0);
    const openCount = total - closedCount;
    // staleOpenCount: open tasks whose created_at is older than STALE_OPEN_THRESHOLD_DAYS (21) —
    // " Nobody has touched this backlog item in three weeks" is the actionable signal; the
    // threshold is documented in `aiqa stats --help`/usage and exported below for callers that
    // want to render it.
    const staleCutoff = new Date(Date.now() - STALE_OPEN_THRESHOLD_DAYS * 24 * 60 * 60 * 1000).toISOString();
    const staleWhere = filters.project
      ? `status NOT IN ($cd0, $cd1) AND created_at < $stale AND project = $project`
      : `status NOT IN ($cd0, $cd1) AND created_at < $stale`;
    const staleParams: Record<string, string> = { $cd0: CLOSED_STATUSES[0], $cd1: CLOSED_STATUSES[1], $stale: staleCutoff, ...(filters.project ? { $project: filters.project } : {}) };
    const staleOpenCount = (db.query(`SELECT COUNT(*) AS c FROM tasks WHERE ${staleWhere}`).get(staleParams) as { c: number }).c;
    // closedLast14Days: closures derived from transition events / History (closedTasksWithClosures
    // — NOT updated_at), counted over the trailing 14 days.
    const closed14Cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000).toISOString();
    const closedLast14Days = closedTasksWithClosures(filters).filter((t) => t.closedAt !== null && t.closedAt >= closed14Cutoff).length;

    return { total, byStatus, byProject, regressions, byProjectStatus, attention, openCount, staleOpenCount, closedLast14Days, staleOpenThresholdDays: STALE_OPEN_THRESHOLD_DAYS };
  } finally { db.close(); }
}

// Terminal statuses never accrue an open-ended trailing interval — once a task lands here it
// stops moving, so there is no "time since the last History entry" to attribute to anything.
const TERMINAL_STATUSES = new Set(["done", "archived"]);

// Maps a single "## History" bullet's free-text action (as written by move.ts/done.ts/fail.ts/
// pass.ts — see buildTaskBody for "created") to the status the task was in immediately AFTER that
// entry fired, so a run of entries can be turned into [status, from, to] intervals. This is the
// one place that decodes that free text back into a status; it deliberately mirrors each command's
// own status-transition logic (in particular pass.ts's regression_required branch) rather than
// inventing a new encoding, per QA-0049's "no new data model" constraint. Returns null for any
// entry text it doesn't recognize (e.g. a hand-edited/legacy History line) so callers can skip it
// instead of misattributing time to a guessed status.
function statusAfterHistoryEntry(text: string, data: TaskData): string | null {
  if (text === "created") return "backlog";
  if (text === "done") return "done";
  // Phase 10 (commit 3, G6): widened to tolerate an optional trailing " (forced)" suffix -- a
  // --force move (src/commands/move.ts) writes exactly that suffix onto its History line so the
  // audit trail shows the move bypassed the workflow edge-graph check. Without this, the stricter
  // original /^moved to (\S+)$/ would fail to match a forced-move line, return null, and silently
  // drop that whole interval from the cycle-time replay below (see computeCycleTimeStats).
  const moved = text.match(/^moved to (\S+)(?: \(forced\))?$/);
  if (moved) return moved[1];
  if (text.startsWith("manual test failed")) return "manual_test_failed";
  if (text.startsWith("manual test passed")) {
    return data.regression_required === "true" ? "needs_regression" : "ready_for_final_review";
  }
  return null;
}

export type TaskCycleTime = {
  id: string;
  project: string;
  status: string;
  totalMs: number;
  byStatus: [string, number][];
};

export type CycleTimeStats = {
  perTask: TaskCycleTime[];
  byProjectStatus: [string, [string, number][]][];
  overallByStatus: [string, number][];
};

// Computes time-in-status per task (and rolled up per project / overall) purely by replaying each
// task's "## History" section — the append-only log move.ts/done.ts/fail.ts/pass.ts already write
// on every transition. No new table/column is introduced: this is a read-time query over data that
// already exists, per QA-0049.
export function computeCycleTimeStats(filters: { project?: string } = {}): CycleTimeStats {
  const items = queryTasksWithBody(filters);
  const now = Date.parse(nowIso());
  const perTask: TaskCycleTime[] = [];
  const byProjectStatus = new Map<string, Map<string, number>>();
  const overallByStatus = new Map<string, number>();

  for (const { data, body } of items) {
    const section = extractSection(body, "## History");
    if (!section) continue;
    const rawEntries = parseBulletLines(section.slice(1)).filter((e) => e.ts !== "");
    if (rawEntries.length === 0) continue;
    // appendUnderHeading (core/frontmatter.ts) always inserts new lines immediately after the
    // heading, so every real "## History" section written by move.ts/done.ts/fail.ts/pass.ts is
    // NEWEST-FIRST (entries[0] is the most recent transition), the opposite of the chronological
    // (oldest-first) order the interval math below needs. Sort into ascending timestamp order here
    // -- rather than assuming a fixed on-disk order -- so this is correct for real newest-first
    // History sections and tolerant of any hand-edited/legacy section regardless of its ordering.
    const entries = rawEntries
      .map((e, idx) => ({ e, idx }))
      .sort((a, b) => Date.parse(a.e.ts) - Date.parse(b.e.ts) || a.idx - b.idx)
      .map(({ e }) => e);

    const taskByStatus = new Map<string, number>();
    const terminal = TERMINAL_STATUSES.has(data.status);
    const firstMs = Date.parse(entries[0].ts);
    let lastBoundaryMs = firstMs;

    let lastStatus: string | null = null;
    for (let i = 0; i < entries.length; i++) {
      // A project move (`aiqa mv`) changes no status: it keeps counting the status that was active.
      const status: string | null = entries[i].text.startsWith("moved from ") ? lastStatus : statusAfterHistoryEntry(entries[i].text, data);
      if (status !== null) lastStatus = status;
      const startMs = Date.parse(entries[i].ts);
      const hasNext = i + 1 < entries.length;
      const endMs = hasNext ? Date.parse(entries[i + 1].ts) : (terminal ? startMs : now);
      lastBoundaryMs = endMs;
      if (status === null) continue;
      const durationMs = endMs - startMs;
      if (durationMs <= 0) continue;
      taskByStatus.set(status, (taskByStatus.get(status) ?? 0) + durationMs);

      let projMap = byProjectStatus.get(data.project);
      if (!projMap) { projMap = new Map(); byProjectStatus.set(data.project, projMap); }
      projMap.set(status, (projMap.get(status) ?? 0) + durationMs);

      overallByStatus.set(status, (overallByStatus.get(status) ?? 0) + durationMs);
    }

    perTask.push({
      id: data.id,
      project: data.project,
      status: data.status,
      totalMs: Math.max(0, lastBoundaryMs - firstMs),
      byStatus: [...taskByStatus.entries()],
    });
  }

  return {
    perTask,
    byProjectStatus: [...byProjectStatus.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([project, m]): [string, [string, number][]] => [project, [...m.entries()]]),
    overallByStatus: [...overallByStatus.entries()],
  };
}
