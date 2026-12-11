import type { Database } from "bun:sqlite";
import type { RequestContext } from "./context";
import { nextSeq, seedReviewCounter } from "./db";
import { resolvePrincipalId } from "./principals";
import {
  allocateWithRetry,
  currentReviewedState,
  implementationActor,
  getTaskPolicy,
  insertEvent,
  loadTask,
  requireCurrentTaskZone,
  resolveActor,
  type ReviewedState,
} from "./store";
import { nowIso } from "./task";
import { enqueueOutbox } from "./outbox";
import { redactString } from "./redact";

// Phase 8 (docs/architecture/agent-work-ledger-plan.md Section 9): a real, queryable review
// record -- replaces the old actor-diffing inference (implementationActor() vs.
// finalVerificationActor() comparison) src/core/store.ts's independentReviewProblems() used to
// perform. See src/core/store.ts's reviewProblems() for the DoD-gate consumer of this module.

export interface ReviewRecord {
  id: string;
  taskId: string;
  reviewerPrincipalId: string;
  reviewerActor: string;
  reviewedCommit: string;
  reviewedDiffHash: string;
  verdict: "approved" | "changes_requested" | "rejected";
  findings: string;
  createdAt: string;
}

type ReviewRow = {
  id: string;
  seq: number;
  task_id: string;
  reviewer_principal_id: string;
  reviewer_actor: string;
  reviewed_commit: string;
  reviewed_diff_hash: string;
  verdict: string;
  findings: string;
  created_at: string;
};

function rowToReview(row: ReviewRow): ReviewRecord {
  return {
    id: row.id,
    taskId: row.task_id,
    reviewerPrincipalId: row.reviewer_principal_id,
    reviewerActor: row.reviewer_actor,
    reviewedCommit: row.reviewed_commit,
    reviewedDiffHash: row.reviewed_diff_hash,
    verdict: row.verdict as ReviewRecord["verdict"],
    findings: row.findings,
    createdAt: row.created_at,
  };
}

const BLOCKING_VERDICTS = new Set(["changes_requested", "rejected"]);

// Fail-open WIDENING of the headline fail-closed rule (implementer === null -> reviewProblems
// blocks `aiqa done`): if implementationActor() (the "moved to ready_for_manual_test" event actor,
// src/core/store.ts) returns null, fall back to the newest `attempts` row for this task WHOSE
// actor IS NOT NULL -- not just "the newest row" outright, since a newer null-actor attempt (e.g.
// one recorded before AIQA_ACTOR was set) must not mask an earlier attempt that DOES carry a known
// implementer. If no attempts row has a non-null actor either, this remains null and the caller's
// fail-closed rule applies.
export function resolvedImplementerActor(db: Database, taskId: string): string | null {
  const direct = implementationActor(db, taskId);
  if (direct !== null) return direct;
  const row = db
    // ORDER BY seq (the monotonic INTEGER counter), not the TEXT `AT-NNNN` id: the id's 4-digit
    // zero-padding stops capping past 9999, so a lexicographic sort would pick a stale "newest".
    .query("SELECT actor FROM attempts WHERE task_id=$task_id AND actor IS NOT NULL ORDER BY seq DESC LIMIT 1")
    .get({ $task_id: taskId }) as { actor: string | null } | null;
  return row ? row.actor : null;
}

// Historical events without an authenticated principal cannot prove service-mode identity.
export function resolvedImplementerPrincipalId(db: Database, taskId: string): string | null {
  const events = db.query("SELECT command, detail FROM events WHERE task_id=? AND command IN ('move', 'attempt_start') ORDER BY id DESC").all(taskId) as Array<{ command: string; detail: string }>;
  let attemptPrincipal: string | null = null;
  for (const event of events) {
    let detail: { to?: unknown; principal_id?: unknown };
    try { detail = JSON.parse(event.detail); } catch { continue; }
    if (event.command === "move" && detail.to === "ready_for_manual_test") {
      return typeof detail.principal_id === "string" ? detail.principal_id : null;
    }
    if (event.command === "attempt_start" && attemptPrincipal === null && typeof detail.principal_id === "string") {
      attemptPrincipal = detail.principal_id;
    }
  }
  return attemptPrincipal;
}

export function isImplementer(db: Database, taskId: string, principalId: string | null, actor: string): boolean {
  const implementationPrincipal = resolvedImplementerPrincipalId(db, taskId);
  if (implementationPrincipal && principalId) return implementationPrincipal === principalId;
  return resolvedImplementerActor(db, taskId) === actor;
}

export function listReviews(db: Database, taskId: string): ReviewRecord[] {
  // Append-only table -- ALL rows, never filtered, ORDER BY rowid ASC (monotonic insertion order).
  const rows = db.query("SELECT * FROM reviews WHERE task_id=? ORDER BY rowid ASC").all(taskId) as ReviewRow[];
  return rows.map(rowToReview);
}

// The most recent review row whose (reviewed_commit, reviewed_diff_hash) matches the CURRENT
// state -- i.e. a review that is still valid evidence about the exact code as it stands right now.
// No seq-based ordering needed: rowid is monotonic for this INSERT-only table, the same guarantee
// seq would give.
export function currentValidReview(db: Database, taskId: string, state: ReviewedState): ReviewRecord | null {
  const row = db
    .query(
      "SELECT * FROM reviews WHERE task_id=$task_id AND reviewed_commit=$commit AND reviewed_diff_hash=$diff_hash ORDER BY rowid DESC LIMIT 1"
    )
    .get({ $task_id: taskId, $commit: state.commit, $diff_hash: state.diffHash }) as ReviewRow | null;
  return row ? rowToReview(row) : null;
}

// Single source of truth for "is this review row current" -- delegated to by src/commands/
// review.ts, src/commands/show.ts, and src/server/api-v1.ts, all of which previously computed
// this themselves and disagreed. review.ts's prior local reimplementation marked EVERY row whose
// (reviewedCommit, reviewedDiffHash) matched the current state as current, instead of only the
// single newest matching row (currentValidReview's definition, the one reviewProblems()/`aiqa
// done` actually uses) -- meaning a retracted changes_requested review followed by a fresh
// approved review against the same unchanged tree showed BOTH rows as CURRENT. state/current are
// computed once here, not per row, fixing the redundant per-row currentValidReview() calls
// show.ts and api-v1.ts each used to make in a .map() loop.
export function annotateReviewCurrency(
  db: Database,
  taskId: string,
  reviews: ReviewRecord[]
): (ReviewRecord & { current: boolean })[] {
  const { data } = loadTask(taskId);
  const state = currentReviewedState(data);
  const current = state !== null ? currentValidReview(db, taskId, state) : null;
  return reviews.map((r) => ({ ...r, current: current !== null && current.id === r.id }));
}

export function submitReview(
  db: Database,
  taskId: string,
  ctx: RequestContext,
  fields: { verdict: ReviewRecord["verdict"]; findings?: string }
): ReviewRecord {
  const reviewerActor = resolveActor(ctx);
  if (!reviewerActor) {
    throw new Error("cannot submit a review without an identity: set AIQA_ACTOR (or authenticate a principal token)");
  }

  const findings = redactString(fields.findings ?? "");
  if (BLOCKING_VERDICTS.has(fields.verdict) && findings.trim().length === 0) {
    throw new Error(`findings are required for verdict "${fields.verdict}"`);
  }

  return allocateWithRetry(db, (): ReviewRecord => {
    const taskRow = db.query("SELECT id FROM tasks WHERE id=?").get(taskId);
    if (!taskRow) throw new Error(`Task not found: ${taskId}`);
    requireCurrentTaskZone(db, taskId, ctx);

    const reviewerPrincipalId = resolvePrincipalId(db, ctx);

    // Moves record the authenticated actor in the implementation attempt.
    const implementer = resolvedImplementerActor(db, taskId);
    if ((ctx.principalId || ctx.principalType === "service") && implementer !== null && !resolvedImplementerPrincipalId(db, taskId) && getTaskPolicy(taskId).requireIndependentReviewer) {
      throw new Error(`cannot determine authenticated implementer of ${taskId}; record a new implementation attempt`);
    }
    if (implementer !== null && isImplementer(db, taskId, ctx.principalId, reviewerActor)) {
      throw new Error(`the implementer of ${taskId} ("${reviewerActor}") cannot review their own work`);
    }

    const { data } = loadTask(taskId);
    const state = currentReviewedState(data);
    if (!state) throw new Error(`cannot resolve ${taskId}'s repo to record what was reviewed`);

    // Durable counter (db.ts's id_counters, migration 008): same reuse hazard as the QA/AT
    // allocators in store.ts -- deleteTaskRows empties `reviews` for a deleted task, while that
    // review's outbox events and `events` rows remain under this id.
    const seq = nextSeq(db, "REV", () => seedReviewCounter(db));
    const id = `REV-${String(seq).padStart(4, "0")}`;
    const createdAt = nowIso();

    db.query(
      `INSERT INTO reviews
         (id, seq, task_id, reviewer_principal_id, reviewer_actor, reviewed_commit, reviewed_diff_hash, verdict, findings, created_at)
       VALUES ($id,$seq,$task_id,$reviewer_principal_id,$reviewer_actor,$reviewed_commit,$reviewed_diff_hash,$verdict,$findings,$created_at)`
    ).run({
      $id: id,
      $seq: seq,
      $task_id: taskId,
      $reviewer_principal_id: reviewerPrincipalId,
      $reviewer_actor: reviewerActor,
      $reviewed_commit: state.commit,
      $reviewed_diff_hash: state.diffHash,
      $verdict: fields.verdict,
      $findings: findings,
      $created_at: createdAt,
    });

    // Metadata ONLY, NEVER `findings` in the event detail -- events are swept into git-committed
    // events.jsonl by the normal autoCommit path, and free-text review prose gets the same
    // discipline every other token-material-adjacent field in this codebase already gets (see
    // principals.ts's mintToken/FIX F-A).
    insertEvent(
      db,
      "review.submit",
      taskId,
      { review_id: id, verdict: fields.verdict, reviewed_commit: state.commit, reviewed_diff_hash: state.diffHash, review_origin: ctx.principalId || ctx.principalType === "service" ? "service" : "local" },
      ctx
    );
    enqueueOutbox(db, {
      eventType: "review.completed",
      aggregateType: "review",
      aggregateId: id,
      discriminator: "completed",
      payload: { review_id: id, task_id: taskId, verdict: fields.verdict },
    });

    return {
      id,
      taskId,
      reviewerPrincipalId,
      reviewerActor,
      reviewedCommit: state.commit,
      reviewedDiffHash: state.diffHash,
      verdict: fields.verdict,
      findings,
      createdAt,
    };
  });
}
