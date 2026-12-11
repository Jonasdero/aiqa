import type { Database } from "bun:sqlite";
import { coerceRisk } from "./task";

// Phase 9 (docs/architecture/agent-work-ledger-plan.md Section 9): the generalized, risk-based
// completion policy. Phase 8 shipped exactly ONE policy flag
// (`task_policy.require_independent_reviewer`); this module generalizes the SHAPE -- seven flags,
// risk-tier defaults, and one resolution rule -- while keeping the storage encoding
// (TEXT 'true'/'false', matching the pre-existing column and `tasks.regression_required`) so there
// is never a second boolean encoding in this schema.
//
// This module is deliberately the DB-free-ish half of the feature (it takes an already-open
// Database handle for the one read it owns, and imports nothing from ./store), the same split
// core/scope.ts and core/reviews.ts already use: the gate LOGIC that consumes these flags lives in
// src/core/store.ts beside reviewProblems()/activeLeaseProblems().

export interface TaskPolicy {
  requireFreshVerification: boolean;
  requireIndependentReviewer: boolean;
  enforceScope: boolean;
  enforceRepoBinding: boolean;
  requireCleanWorktree: boolean;
  requireVerificationSuccess: boolean;
  requireHumanApproval: boolean;
}

// The single mapping from TaskPolicy field -> `task_policy` column name. The CLI flag name is
// derived from the column (underscores -> dashes, see policyFlagName below) rather than listed a
// third time, so the column, the field, and `--require-fresh-verification` can never drift.
//
// `require_verification_success` is deliberately NOT named `require_ci_success` (Fable FIX 3):
// it enforces "a green, non-stale `verification_runs` row exists at the current HEAD" and never
// reads GitHub Actions or any other CI system. Shipping a column named `ci_success` that never
// consults CI would be fake enforcement; the rename is free now and would cost a migration dance
// after ship. See the doc amendment for the brief-name -> actual-name mapping.
export const POLICY_COLUMNS: Record<keyof TaskPolicy, string> = {
  requireFreshVerification: "require_fresh_verification",
  requireIndependentReviewer: "require_independent_reviewer",
  enforceScope: "enforce_scope",
  enforceRepoBinding: "enforce_repo_binding",
  requireCleanWorktree: "require_clean_worktree",
  requireVerificationSuccess: "require_verification_success",
  requireHumanApproval: "require_human_approval",
};

export const POLICY_KEYS = Object.keys(POLICY_COLUMNS) as (keyof TaskPolicy)[];

// `--require-fresh-verification` etc. One derivation, shared by the CLI parser (src/cli.ts) and by
// every fail-closed problem message's "disable this gate with ..." hint (Fable FIX 4), so an error
// message can never name a flag spelling the parser doesn't accept.
export function policyFlagName(key: keyof TaskPolicy): string {
  return POLICY_COLUMNS[key].replace(/_/g, "-");
}

// Every fail-closed problem line names its exact escape hatch (Fable FIX 4). Asserted by string
// match in test/commands/done.policy-gates.test.ts for all seven flags.
export function policyDisableHint(taskId: string, key: keyof TaskPolicy): string {
  return `aiqa policy set ${taskId} --${policyFlagName(key)}=false`;
}

// The documented LEGACY policy. It has TWO roles that MUST stay byte-for-byte identical (asserted
// by test/core/db.test.ts's T-M4 consistency test):
//  (1) what every `ensureColumn` ALTER's `DEFAULT 'false'` produces for pre-Phase-9 `task_policy`
//      rows (src/core/db.ts's ensureColumns);
//  (2) the resolved policy for a task with NO `task_policy` row at all (resolveTaskPolicy below).
// All-false IS today's exact behavior: every gate below is a stderr warning, nothing blocks. That
// is why this phase needs no backfill migration -- see Section 6 of the plan doc.
export const LEGACY_POLICY: TaskPolicy = {
  requireFreshVerification: false,
  requireIndependentReviewer: false,
  enforceScope: false,
  enforceRepoBinding: false,
  requireCleanWorktree: false,
  requireVerificationSuccess: false,
  requireHumanApproval: false,
};

// Cumulative risk tiers. Keyed through coerceRisk() (src/core/task.ts) so an unknown/garbage risk
// string lands on `medium` -- NOT on the most lenient tier, which would make a corrupted risk
// field a silent policy downgrade.
//
// | flag                          | low | medium | high | regulated |
// | require_fresh_verification    |  x  |   x    |  x   |     x     |
// | require_independent_reviewer  |     |   x    |  x   |     x     |
// | enforce_scope                 |     |   x    |  x   |     x     |
// | enforce_repo_binding          |     |   x    |  x   |     x     |
// | require_clean_worktree        |     |        |  x   |     x     |
// | require_verification_success  |     |        |  x   |     x     |
// | require_human_approval        |     |        |      |     x     |
export function defaultPolicyForRisk(risk: string): TaskPolicy {
  const tier = coerceRisk(risk);
  const medium = tier === "medium" || tier === "high" || tier === "regulated";
  const high = tier === "high" || tier === "regulated";
  const regulated = tier === "regulated";
  return {
    requireFreshVerification: true,
    requireIndependentReviewer: medium,
    enforceScope: medium,
    enforceRepoBinding: medium,
    requireCleanWorktree: high,
    requireVerificationSuccess: high,
    requireHumanApproval: regulated,
  };
}

export function policyEquals(a: TaskPolicy, b: TaskPolicy): boolean {
  return POLICY_KEYS.every((k) => a[k] === b[k]);
}

export type TaskPolicyRow = Record<string, string>;

export function rowToTaskPolicy(row: TaskPolicyRow): TaskPolicy {
  const out = {} as TaskPolicy;
  for (const key of POLICY_KEYS) out[key] = row[POLICY_COLUMNS[key]] === "true";
  return out;
}

// The ONE resolution rule: a `task_policy` row is authoritative; the ABSENCE of a row resolves to
// LEGACY_POLICY (see the LEGACY_POLICY comment for why that is deliberately not backfilled).
export function resolveTaskPolicy(db: Database, taskId: string): TaskPolicy {
  const columns = POLICY_KEYS.map((k) => POLICY_COLUMNS[k]).join(", ");
  const row = db.query(`SELECT ${columns} FROM task_policy WHERE task_id=?`).get(taskId) as TaskPolicyRow | null;
  return row ? rowToTaskPolicy(row) : { ...LEGACY_POLICY };
}
