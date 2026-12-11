# ADR 0001: Epics/Subtasks Data Model

**Status:** Accepted
**Date:** 2026-07-14
**Related:** the SQLite task schema (`src/core/db.ts`), which this ADR extends

## Context

The task board is currently flat: every row in `tasks` is a single unit of work gated by the same
Definition-of-Done (acceptance criteria fully checked, latest test result a pass, and — if
`regression_required` — at least one regression). Some units of work are naturally a group of
smaller tasks (an "epic") rather than content to be implemented and tested directly. We need a way
to:

1. Group tasks under a parent without inventing a second table or a second ID scheme.
2. Mark a task as a grouping container ("epic") without weakening the existing `type` enum's
   meaning (`bug` | `feature` | `regression` describes *what kind of work item this is*; whether it
   groups other tasks is an orthogonal axis).
3. Prevent the hierarchy from becoming an arbitrarily deep or cyclic tree, which would complicate
   every done-gate and UI traversal for a need nobody has expressed.
4. Keep the done-gate a single, shared choke point — the same guarantee the SQLite migration ADR
   established for `runDone`/`importFromMarkdown` (`doneContentProblems`) — rather than forking a
   second, epic-flavored gate that can drift from the original.

## Decision

### 1. One-to-many self-referencing `parent_id` on `tasks`

Add a single nullable column to the existing `tasks` table:

```sql
ALTER TABLE tasks ADD COLUMN parent_id TEXT REFERENCES tasks(id);
CREATE INDEX IF NOT EXISTS idx_tasks_parent ON tasks(parent_id);
```

`parent_id IS NULL` means "top-level task" (the current, only state today). A non-null `parent_id`
means "this task is a child of the task with that id." This is a plain adjacency-list
self-reference on the table that already exists — no new `epics` table, no join table, no second
ID sequence. It reuses the same `TEXT` id shape (`QA-NNNN`) tasks already have, so every existing
lookup (`loadTask`, `queryTasks`, event `task_id`) needs no new ID format handling.

### 2. Additive `role` column instead of extending the `type` CHECK

Add:

```sql
ALTER TABLE tasks ADD COLUMN role TEXT NOT NULL DEFAULT 'task' CHECK (role IN ('task','epic'));
```

`type` (`bug` | `feature` | `regression`) stays exactly as it is. It answers "what kind of work is
this," which is orthogonal to "is this a container for other tasks." A new `role` column answers
the latter, defaulting every existing and future row to `'task'` so the change is fully additive:
no existing row needs a backfill decision, and no existing query that reads `type` changes meaning.

**Why not fold `epic` into the `type` enum instead (e.g. `type IN ('bug','feature','regression','epic')`)?**
SQLite has no `ALTER TABLE ... ALTER COLUMN` and no `DROP CONSTRAINT` — a `CHECK` constraint is
fixed at table-creation time. Changing an existing `CHECK` requires the standard SQLite
"12-step" rebuild: create a new table with the new constraint, copy every row across, drop the old
table, rename the new one into place, and recreate every index/trigger that referenced it. That is
a real migration with real risk (a partially-copied table on crash mid-migration, every index
needing to be re-declared, `sqlite_master` and any views trailing behind) for a change that
`ADD COLUMN ... CHECK (...)` gets for free: SQLite explicitly supports adding a column with its own
`CHECK`/`DEFAULT` without touching existing rows or requiring a table rebuild, because the new
column's constraint is evaluated only against values as they're written, never retroactively
against history. Given the SQLite migration ADR's own precedent — CHECK constraints as "the loud
backstop," never silently patched — an additive column with an additive constraint is strictly
lower-risk than mutating the one that already governs `type`, for identical modeling power.

### 3. Single-level nesting only

A task with children (`SELECT 1 FROM tasks WHERE parent_id = ?`) cannot itself acquire a
`parent_id`, and a task that already has a `parent_id` cannot be assigned children (i.e. no other
task may set its `parent_id` to that task's id). Both directions are enforced by the same write
path that assigns `parent_id`:

```
setParent(childId, parentId):
  if parentId is not null:
    parent = loadTask(parentId)
    if parent.role != 'epic': reject ("only an epic may be a parent")
    if parent.parent_id is not null: reject ("an epic cannot itself be a child")
    if countChildren(childId) > 0: reject ("a task with children cannot become a child")
```

This makes the hierarchy exactly two levels deep: epics at the top, tasks (never epics) as
children. A cycle (`A` is an ancestor of `B` is an ancestor of `A`) is impossible by construction,
because the only way to acquire a `parent_id` is to point at a childless, parent-less epic — there
is no chain to traverse and therefore nothing for a cycle-detection pass to need to catch. This is
deliberately narrower than a general tree/DAG: nobody has asked for nested epics, and a general
tree reopens exactly the traversal and cycle-detection cost this ADR exists to avoid.

### 4. Only `role = 'epic'` tasks may be parents

`parent_id` may only reference a row where `role = 'epic'`. A plain task (`role = 'task'`) can never
have children — enforced by the same `setParent` check in point 3 (`parent.role != 'epic': reject`).
Combined with point 3's "an epic cannot itself be a child," this gives a strict two-tier shape:
epics are always roots, tasks are always leaves (whether standalone or a child), and `role` alone
tells a reader which tier a row belongs to without needing to inspect `parent_id`.

### 5. Shared Definition-of-Done gate, extended not forked

`doneContentProblems(data, body, regressionCount)` (`src/core/store.ts`) remains the single choke
point both `runDone` and `importFromMarkdown` call — this ADR extends its rules rather than adding
a second gate:

- **Any task with open children cannot be marked done**, whether it is an epic or (in principle) a
  plain task — the check is on "does this row have any child rows not in a done-equivalent state,"
  not on `role`. In practice under point 4 only epics have children, so this rule's only live case
  today is: an epic with any child whose status is not `done` is blocked from `done`.
- **Epics skip their own content checks.** An epic is a grouping container, not implemented or
  tested content — it has no acceptance criteria to check and no test result to record. So for
  `role = 'epic'`, `doneContentProblems` skips the `acceptance criteria` and `latest test result`
  checks entirely (and skips `regression_required`, which is meaningless for a container). Plain
  tasks (`role = 'task'`, whether a child or standalone) keep every existing check unchanged.
- **Epics still require all children done.** Skipping content checks does not skip the children
  check: an epic's own `done` transition still requires `countOpenChildren(id) === 0`. An epic
  with zero children is trivially done-able on its own gate (nothing open to block it) — this ADR
  takes no position on whether an empty epic is good practice, only that it is not blocked by this
  gate.

Concretely, `doneContentProblems` gains one new parameter (open-child count) and one `role` branch:

```
doneContentProblems(data, body, regressionCount, openChildCount):
  problems = []
  if openChildCount > 0:
    problems.push("has N open child task(s)")
  if data.role != 'epic':
    // existing acceptance-criteria / test-result / regression-required checks, unchanged
    ...
  return problems
```

This keeps the "one gate, no drift" guarantee the SQLite migration ADR established: there is still
exactly one function both `done` and `import markdown` call, and the epic behavior is a branch
inside it, not a parallel implementation.

## Consequences

- **Additive migration, zero data risk.** Both new columns are `ADD COLUMN` with a `DEFAULT`, so
  every existing row is valid the instant the migration runs, with no backfill decision and no
  table rebuild.
- **`role` and `type` are independent axes.** A bug, feature, or regression task can in principle be
  promoted to an epic (rare in practice, but the model does not forbid it) without touching `type`.
- **Two-tier hierarchy is a deliberate ceiling, not an oversight.** If nested epics are ever needed,
  that is a new decision (and likely a new ADR) that trades this design's cycle-freedom-by-construction
  for general-tree traversal and cycle detection — not a small follow-on patch to this one.
- **UI/CLI surfaces** (board, `show`, `context`) gain new work to render an epic's children and
  roll up their status, but that is implementation scope for a follow-on plan, not this ADR.

## Alternatives Considered

- **Extend the `type` CHECK to include `'epic'`.** Rejected: requires a full SQLite table rebuild
  to alter an existing CHECK constraint (see point 2); conflates "kind of work" with "is a
  container," which are orthogonal.
- **A separate `epics` table with its own id sequence and a join table for membership.** Rejected:
  doubles the ID schemes and lookup paths for a relationship (`tasks` referencing `tasks`) SQLite
  already models natively via a self-referencing foreign key; would also require every existing
  `task_id`-shaped code path (events, regressions, evidence) to special-case whether an id belongs
  to `tasks` or `epics`.
- **General multi-level tree (arbitrary nesting) with cycle detection on write.** Rejected as
  premature: no current need for nested epics, and it trades this design's "cycles are impossible
  by construction" guarantee for an ongoing cycle-detection cost on every re-parent.
