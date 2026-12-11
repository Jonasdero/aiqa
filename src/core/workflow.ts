// Phase 10 (docs/architecture/agent-work-ledger-plan.md): the per-kind workflow model.
//
// Today every task -- a bug fix, a research question, a finance approval -- is forced through the
// SAME 10-status pipeline (src/core/status.ts, pre-Phase-10). That pipeline was designed around
// code changes: it has a manual-test loop (ready_for_manual_test / manual_test_failed /
// needs_regression) that makes sense for a bug or a feature, but is structurally meaningless for a
// research note or a finance approval -- there is no "manual test" to run on those. Rather than
// stretch one pipeline to cover every kind of work (or worse, let non-code tasks sit in
// ready_for_manual_test forever because nothing will ever move them out), this module gives each
// KIND of task its own PIPELINE, and routes each kind to its pipeline via a WORKFLOW name.
//
// This module is intentionally standalone: it imports nothing, not even from other src/core
// files. Everything a caller needs -- kinds, workflows, pipelines, and the legal-transition graph
// -- is derived here from a small set of literal tables, so the module can be loaded (and its
// edge graph generated) with zero initialization order concerns anywhere it's eventually wired in.

// The five pipelines. Each is the ordered list of statuses a task of that workflow moves through
// left-to-right in the common case. `development` is today's exact 10-status order minus the two
// universal statuses (blocked/archived are handled separately -- see UNIVERSAL_STATUSES below,
// they apply to every workflow and aren't part of any one pipeline's "normal path").
// `general`/`communication`/`finance` are identical on purpose: a research task, a communication
// task, and a finance task all follow the same shape (backlog -> AI drafts -> in progress ->
// final review -> done) with no manual-test loop, because none of those kinds of work have a
// manual QA step to loop through. `operations` gets its own shape: an ops change (e.g. a deploy or
// a config change) needs a "did this actually work" checkpoint (`verifying`) and an explicit
// "it didn't, we reverted" state (`rolled_back`) that plain code work doesn't need.
const PIPELINES = {
  development:   ["backlog","ready_for_ai","in_progress","ready_for_manual_test",
                  "manual_test_failed","needs_regression","ready_for_final_review","done"],
  general:       ["backlog","ready_for_ai","in_progress","ready_for_final_review","done"],
  communication: ["backlog","ready_for_ai","in_progress","ready_for_final_review","done"],
  finance:       ["backlog","ready_for_ai","in_progress","ready_for_final_review","done"],
  operations:    ["backlog","ready_for_ai","in_progress","verifying","rolled_back",
                  "ready_for_final_review","done"],
} as const;

export { PIPELINES };

export type Workflow = keyof typeof PIPELINES;

// Derived, not hand-listed a second time: the workflow names ARE the PIPELINES keys, so listing
// them again here would just be a second place for the set to drift out of sync with PIPELINES.
export const WORKFLOWS = Object.keys(PIPELINES) as readonly Workflow[];

export function pipelineFor(w: Workflow): readonly string[] {
  return PIPELINES[w];
}

// Statuses that apply to EVERY workflow, outside any one pipeline's normal left-to-right path.
// `blocked` means "something external is stopping progress" and `archived` means "we're done
// caring about this task" -- both are meaningful regardless of what kind of work the task is, so
// they live here once instead of being repeated inside each pipeline array above.
export const UNIVERSAL_STATUSES = ["blocked","archived"] as const;

// Statuses a task can be sent BACK to for rework/reopening. Not every pipeline contains every one
// of these (e.g. `general` has no `ready_for_manual_test`) -- REENTRY is the full candidate set;
// each workflow's actual reentry targets are REENTRY intersected with that workflow's own
// pipeline (see the edge-generation loop below).
const REENTRY = ["backlog","ready_for_ai","in_progress","ready_for_manual_test","verifying"] as const;

// The 11 task kinds and the workflow each one routes through. Order is a contract (TASK_KINDS
// below preserves it) so a kind's position in CLI help / dropdowns stays stable across edits.
// `bug`/`feature`/`regression` are code work -> `development` (the only workflow with a
// manual-test loop). `research`/`maintenance`/`review`/`decision`/`personal` are non-code work
// with no manual-test step -> `general`. `communication`, `finance`, and `operations` each get
// their own dedicated workflow because their pipelines differ from `general` and from each other.
export const KIND_WORKFLOW: Record<TaskKind, Workflow> = {
  bug: "development",
  feature: "development",
  regression: "development",
  research: "general",
  maintenance: "general",
  review: "general",
  decision: "general",
  personal: "general",
  communication: "communication",
  finance: "finance",
  operations: "operations",
};

// Derived from KIND_WORKFLOW's own key order rather than hand-listed a second time, so the two
// can never drift apart.
export const TASK_KINDS = Object.keys(KIND_WORKFLOW) as readonly TaskKind[];

export type TaskKind =
  | "bug" | "feature" | "regression"
  | "research" | "maintenance" | "review" | "decision" | "personal"
  | "communication" | "finance" | "operations";

export function isValidTaskKind(k: string): k is TaskKind {
  return (TASK_KINDS as readonly string[]).includes(k);
}

// Routing only. A row with an unknown/corrupt `kind` (hand-edited markdown, a future kind added by
// a newer version of this tool and read by an older one, etc.) still needs SOME workflow to render
// against -- falling back to `general` lets read paths keep working instead of throwing on every
// row that mentions the task. This is NOT a write-path permission: any later commit that accepts a
// `kind` on create/update must reject an unknown kind explicitly rather than silently routing it
// through this fallback -- workflowFor exists for reading/rendering already-stored rows, never for
// deciding whether a write is allowed.
export function workflowFor(kind: string): Workflow {
  return isValidTaskKind(kind) ? KIND_WORKFLOW[kind] : "general";
}

// Every status name that exists anywhere in this module, as a LITERAL-STRING UNION derived from the
// `as const` tables above rather than widened to `string`. This matters beyond tidiness:
// src/core/status.ts defines `Status = (typeof ALL_STATUSES)[number]`, so typing ALL_STATUSES as
// `readonly string[]` collapsed `Status` all the way down to plain `string` -- which silently made
// isValidStatus's `s is Status` type guard vacuous (every string already IS a Status), removing
// compile-time protection from every caller that relies on it. Deriving the union here restores it
// without status.ts needing to know anything about how PIPELINES is shaped.
export type StatusName = (typeof PIPELINES)[Workflow][number] | (typeof UNIVERSAL_STATUSES)[number];

// The union of every status across every pipeline plus the universal statuses, in the order each
// one is FIRST seen -- iterating PIPELINES in its declared order (development, general,
// communication, finance, operations) and then UNIVERSAL_STATUSES, deduping as we go. This is
// built generically (not hand-listed) so ALL_STATUSES can never silently drift from PIPELINES: add
// a status to a pipeline above and it appears here automatically, in the position it first shows
// up.
function unionInOrder(): readonly StatusName[] {
  const seen = new Set<string>();
  const out: StatusName[] = [];
  for (const w of WORKFLOWS) {
    for (const s of PIPELINES[w]) {
      if (!seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  for (const s of UNIVERSAL_STATUSES) {
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export const ALL_STATUSES: readonly StatusName[] = unionInOrder();

export function statusesFor(w: Workflow): readonly string[] {
  return [...PIPELINES[w], ...UNIVERSAL_STATUSES];
}

// ---------------------------------------------------------------------------------------------
// Legal-transition edge graph, materialized ONCE at module load.
//
// For each workflow's pipeline P (in P's declared order) and reentry = REENTRY filtered down to
// the members that are also in P (keeping REENTRY's relative order):
//
//   1. P[i] -> P[j] for every i < j: any forward skip is legal. Skipping ceremony (e.g. going
//      straight from backlog to in_progress without ever visiting ready_for_ai) is allowed here --
//      substance is gated elsewhere (a "you can't reach done with an open child" style done-gate),
//      not by refusing the transition itself.
//   2. s -> r for every s in P and every r in reentry where idx(r) < idx(s): rework/reopen edges,
//      sending a task backward to an earlier stage of its OWN pipeline.
//   3. s -> "blocked" for every s in P except "done": you can't block a task that's already done.
//   4. s -> "archived" for every s in P, plus "blocked" -> "archived".
//   5. "blocked" -> r for every r in reentry; "archived" -> "backlog" only (not the full reentry
//      set -- see the comment below on why archived has just the one exit).
//
// `blocked` returns to the FIXED reentry set with NO history lookup. `statusAfterHistoryEntry`
// (src/core/store.ts) is a best-effort parser over untrusted, hand-editable markdown history --
// deriving "which status is this blocked task allowed to unblock into" from that parsed text would
// let a hand-edited markdown file grant itself an unblock target, which is a trust hole this graph
// is not going to open. `blocked`'s exits are always the workflow's static reentry set (plus
// archived), never anything read from a task's own history.
//
// `archived` exits to `backlog` ONLY: archiving is meant to be a one-way trip out of active work,
// and un-archiving means "someone decided to work this again" -- which is a restart from the top of
// the pipeline, not a resume into whatever stage it happened to be at before archiving.
//
// Rework (rule 2) gives `done` a plain-move exit back to every reentry status of its own pipeline.
// In `development` specifically that's FOUR exits: done->backlog, done->ready_for_ai,
// done->in_progress, done->ready_for_manual_test -- consistent with `assertParentNotDone`'s
// existing "move it off done first" guidance in src/core/store.ts for reopening a finished parent.
//
// Notably, `ready_for_manual_test` / `manual_test_failed` / `needs_regression` exist ONLY in the
// `development` pipeline -- they are absent from `general`, `communication`, `finance`, AND
// `operations`. That makes `aiqa pass` / `aiqa fail` (which move a task into/out of those three
// statuses) structurally unreachable for all four of those workflows: there is no
// ready_for_manual_test to pass or fail out of, by construction, not by a runtime check.
//
// The IDENTITY edge (from === to) is handled entirely by isLegalTransition's early return below
// and is NEVER added to this materialized map. Every non-status-changing update -- a comment, a
// checkbox toggle, a priority bump, a scope-set, a regression-add follow-up -- passes the
// UNCHANGED status straight through updateTask, and the markdown-import path issues an UPDATE on
// every row regardless of whether status changed. If identity were enumerated into the map, every
// one of those no-op writes would show up as a "real" edge, and a snapshot test over this map would
// no longer describe only REAL transitions. Keeping identity out keeps the map meaningful.
function buildEdges(): Record<Workflow, Map<string, Set<string>>> {
  const result = {} as Record<Workflow, Map<string, Set<string>>>;
  for (const w of WORKFLOWS) {
    const P = PIPELINES[w];
    const reentry = (REENTRY as readonly string[]).filter((r) => (P as readonly string[]).includes(r));
    const idx = (s: string): number => (P as readonly string[]).indexOf(s);
    const map = new Map<string, Set<string>>();
    const add = (from: string, to: string): void => {
      let targets = map.get(from);
      if (!targets) {
        targets = new Set<string>();
        map.set(from, targets);
      }
      targets.add(to);
    };

    // 1. forward
    for (let i = 0; i < P.length; i++) {
      for (let j = i + 1; j < P.length; j++) {
        add(P[i], P[j]);
      }
    }
    // 2. rework/reopen
    for (const s of P) {
      for (const r of reentry) {
        if (idx(r) < idx(s)) add(s, r);
      }
    }
    // 3. to-blocked
    for (const s of P) {
      if (s !== "done") add(s, "blocked");
    }
    // 4. to-archived
    for (const s of P) {
      add(s, "archived");
    }
    add("blocked", "archived");
    // 5. exits
    for (const r of reentry) {
      add("blocked", r);
    }
    add("archived", "backlog");

    result[w] = map;
  }
  return result;
}

const EDGES: Record<Workflow, Map<string, Set<string>>> = buildEdges();

export function legalTargets(w: Workflow, from: string): readonly string[] {
  const targets = EDGES[w].get(from);
  return targets ? [...targets].sort() : [];
}

export function isLegalTransition(w: Workflow, from: string, to: string): boolean {
  if (from === to) return true;
  const targets = EDGES[w].get(from);
  return targets ? targets.has(to) : false;
}

// Phase 10 (commit 3): statuses a plain `aiqa move`/drag-drop must never land a task on directly,
// because a dedicated command already owns the side effects of reaching that status -- `aiqa done`
// runs the Definition-of-Done gate, `aiqa fail --note` records a failure category, and `aiqa pass`
// evaluates regression_required to decide whether needs_regression or ready_for_final_review is
// the right landing spot. `runMove` (src/commands/move.ts) owns the actual rejection and its
// `` Use `X` instead of `aiqa move ... <status>` `` message; `--force` does NOT lift this fence --
// it only lifts the workflow edge-graph check above.
//
// Lives in THIS pure, dependency-free module rather than next to runMove in commands/move.ts
// because it is shared policy data read by BOTH the CLI command path and the browser-bundled UI
// (src/server/ui/util.ts / dragdrop.ts, which already transitively import this module via
// core/status.ts). commands/move.ts pulls in getDb()/bun:sqlite/node:fs -- code the UI bundle
// (Bun.build({ target: "browser" }) in src/server/build.ts) cannot include -- so the UI could never
// import this table from there.
export const MOVE_FORBIDDEN_TARGETS: Record<string, string> = {
  done: "aiqa done",
  manual_test_failed: "aiqa fail --note",
  needs_regression: "aiqa pass (set when regression_required is true)",
};
