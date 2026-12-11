# Workflow

This page explains task kinds, statuses, and the daily loop for a person and for an agent.

## Task kinds and workflows

Each task has a kind. You set the kind with `aiqa new <kind>`. The kind selects one of five
workflows. A workflow is the list of statuses that the task can have.

| Workflow | Kinds | Statuses |
| --- | --- | --- |
| `development` | `bug`, `feature`, `regression` | `backlog`, `ready_for_ai`, `in_progress`, `ready_for_manual_test`, `manual_test_failed`, `needs_regression`, `ready_for_final_review`, `done` |
| `general` | `research`, `maintenance`, `review`, `decision`, `personal` | `backlog`, `ready_for_ai`, `in_progress`, `ready_for_final_review`, `done` |
| `communication` | `communication` | same as `general` |
| `finance` | `finance` | same as `general` |
| `operations` | `operations` | `backlog`, `ready_for_ai`, `in_progress`, `verifying`, `rolled_back`, `ready_for_final_review`, `done` |

Every workflow also has `blocked` and `archived`. Only `development` has the manual test loop, so
`aiqa pass` and `aiqa fail` apply only to bugs, features and regressions.

## Task lifecycle (development workflow)

```mermaid
stateDiagram-v2
  [*] --> backlog: aiqa new
  backlog --> ready_for_ai: aiqa move
  ready_for_ai --> in_progress: aiqa move
  in_progress --> ready_for_manual_test: aiqa move
  ready_for_manual_test --> manual_test_failed: aiqa fail
  manual_test_failed --> in_progress: aiqa move
  ready_for_manual_test --> needs_regression: aiqa pass, regression required
  ready_for_manual_test --> ready_for_final_review: aiqa pass
  needs_regression --> ready_for_final_review: aiqa regression add
  ready_for_final_review --> done: aiqa done, gate passes
  done --> [*]
```

Rules behind the diagram:

- A task can skip forward. For example, `backlog` to `in_progress` is legal.
- A task can go back to an earlier status of its own workflow for rework, also from `done`.
- Any status except `done` can go to `blocked`. Any status can go to `archived`.
- `blocked` returns to a working status of the workflow: `backlog`, `ready_for_ai`, `in_progress`,
  `ready_for_manual_test` or `verifying`. `archived` returns to `backlog` only.
- `aiqa move` cannot set `done`, `manual_test_failed` or `needs_regression`. Use `aiqa done`,
  `aiqa fail` and `aiqa pass`, because these commands record evidence.
- `aiqa move <id> <status> --force` skips the workflow check only. It needs the `admin:policies`
  scope and still respects the other gates.

## The agent loop

aiqa splits the work into steps with different owners. An agent implements. A second agent or a
person reviews. A person tests by hand. A regression case keeps the fix in place.

```mermaid
flowchart TD
  intake["Intake: aiqa new"] --> ready["ready_for_ai"]
  ready --> impl["Implement: aiqa next --role implementer, aiqa context"]
  impl --> verify["Record evidence: aiqa verify --cmd"]
  verify --> review["Review: aiqa review submit"]
  review -- changes_requested --> impl
  review -- approved --> manual["Manual acceptance: aiqa pass or aiqa fail"]
  manual -- fail --> impl
  manual -- pass --> regr["Regression: aiqa regression add"]
  regr --> final["Final review: aiqa done"]
```

The review step is optional unless the task policy requires it. See
[Governance](governance.md#independent-review).

## Daily workflow for a person

1. Open the inbox. It lists tasks that wait for you.

   ```sh
   aiqa ui
   ```

   In the terminal, use `aiqa list --status ready_for_manual_test` and
   `aiqa list --status ready_for_final_review`.

2. Test each task in `ready_for_manual_test`. Pass it (`p` in the UI) or fail it with a note (`f`).

   ```sh
   aiqa pass QA-0007 --note "Export has all columns."
   aiqa fail QA-0008 --note "Export drops the date column."
   ```

3. Close each reviewed task in `ready_for_final_review` (`d` in the UI, or `aiqa done <id>`).
4. File new bugs and ideas as tasks. Hand ready tasks to the agents with
   `aiqa move <id> ready_for_ai` (`a` in the UI).
5. See what changed:

   ```sh
   aiqa recent --closed --since 1d
   aiqa stats
   ```

## Daily workflow for an agent

1. Pick the next task:

   ```sh
   aiqa next --role implementer --project demo --json
   ```

2. Read the brief and start:

   ```sh
   aiqa context QA-0007 --for implementer
   aiqa move QA-0007 in_progress
   ```

3. Change the code. Record real evidence, not a claim:

   ```sh
   aiqa verify QA-0007 --cmd "bun test"
   aiqa comment QA-0007 "Root cause: the export skipped null dates."
   ```

4. Hand the task to a person: `aiqa move QA-0007 ready_for_manual_test`.
5. Log friction as a papercut and continue (see below).
6. Before the agent stops, it files what it found: `aiqa audit: filed <ID>` or
   `aiqa audit: nothing to file`. The [Stop hook](../integrations/agents.md#stop-hook-for-claude-code)
   reminds it.

Use `--json` for all output that a program reads.

## Papercuts

A papercut is a small piece of workflow friction: a dead-end tool call, a flaky command, a
misleading error, missing setup steps. Agents and people log papercuts so that the friction gets
fixed later.

```mermaid
flowchart LR
  hit["Friction happens"] --> add["aiqa papercut add"]
  add --> open["Open papercut"]
  open --> digest["aiqa papercut digest"]
  digest --> fix{"Worth a task?"}
  fix -- yes --> promote["aiqa papercut promote: new bug or feature"]
  fix -- fixed --> resolve["aiqa papercut resolve"]
  fix -- no --> ignore["aiqa papercut ignore"]
```

```sh
aiqa papercut add --category flaky-command --project demo \
  --message "bun test -> timed out once on the first run"
aiqa papercut list --project demo
aiqa papercut digest --project demo
aiqa papercut promote PC-0001 --type bug
```

Categories: `tool-failure`, `documentation`, `setup`, `flaky-command`, `misleading-error`,
`stale-cache`, `workflow`. aiqa counts a repeat of the same friction as one papercut. It ignores paths, process ids and
timestamps when it compares two papercuts.

## Epics, dependencies and links

```sh
aiqa new feature --project demo --title "CSV export" --description "..." --role epic
aiqa new feature --project demo --title "Export dates" --description "..." --parent QA-0010
aiqa depends add QA-0012 --on QA-0011        # QA-0012 waits for QA-0011
aiqa link QA-0013 --related QA-0011          # a plain relation
aiqa link add QA-0011 --system tracker --relation issue --external-id 1234
```

`link add` stores a reference to an external system. aiqa never syncs with that system. For a
synced link to GitHub Issues, see [GitHub Issues sync](../integrations/github.md).

## Edit a task body by hand

Commands cover the usual edits: `aiqa comment`, `aiqa criteria add`, `aiqa testplan add`,
`aiqa check`. For any other edit:

1. Edit `~/.aiqa/tasks/<id>.md`.
2. Run `aiqa import markdown`. aiqa reads the file into the SQLite store.

aiqa ignores a file edit until the import runs.
