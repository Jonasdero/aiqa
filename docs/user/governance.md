# Governance

aiqa makes agents prove their work. This page describes the gates on `done`, independent review,
the per-task policy, leases, zones and the duplicate gate.

## Definition-of-Done gate

`aiqa done <id>` closes a task only when:

- the task is in `ready_for_final_review`;
- every acceptance criterion is checked (`aiqa check`); a `high` or `regulated` task needs at least
  one criterion;
- the latest manual test passed (`aiqa pass`), for the `development` workflow;
- a regression case exists when the task has `--regression-required` (`aiqa regression add`);
- every child task is done, for an epic;
- no active lease holds the task;
- no current review requests changes or rejects the task;
- every gate of the task policy passes (see below).

When the gate refuses, the message names each missing part. A status change to `done` through
`aiqa import markdown` runs the same gate.

## Independent review

```sh
export AIQA_ACTOR=reviewer-1     # local mode needs an actor label for a review
aiqa review submit QA-0001 --verdict approved --findings "Edge cases covered."
aiqa review submit QA-0001 --verdict changes_requested --findings "Null dates still fail."
aiqa review list QA-0001
```

A review records the reviewer, the commit, a hash of the working-tree diff and the verdict.
`review list` marks each review `CURRENT` or `STALE`. A review is current while the commit and the
working tree still match.

- A current `changes_requested` or `rejected` review always blocks `aiqa done`.
- With `--require-independent-reviewer`, `aiqa done` also needs a current `approved` review by an
  actor other than the implementer. When aiqa cannot find the implementer, the repo or a current
  review, the gate blocks.

**Local mode limit.** In local mode, the actor comes from `AIQA_ACTOR` and `AIQA_SESSION_ID`. Any
local caller can set these labels. Self-review prevention is then a working rule, not a security
boundary. Leases and idempotency keys have the same limit, because all local callers share the
`local-operator` principal. In service mode, each principal signs in with its own token, so the
checks use real identities.

Old implementation events without an authenticated principal, and old reviews without a recorded
origin, cannot prove separation of duties in service mode. Record a new implementation attempt and
a new review. Submit local reviews from before origin tracking again.

## Policy gates

Each task can have a policy of seven gates. All gates are off by default. A gate that is off gives a
warning only.

```sh
aiqa policy set QA-0001 --require-fresh-verification --require-independent-reviewer
aiqa policy show QA-0001
aiqa policy set QA-0001 --enforce-scope=false     # turn one gate off
```

`policy set` changes only the flags you give. The other flags keep their values.

| Flag | `aiqa done` is blocked when |
| --- | --- |
| `--require-fresh-verification` | The newest `aiqa verify` run belongs to a commit that is no longer HEAD. No runs: passes. |
| `--require-independent-reviewer` | No current `approved` review by an actor other than the implementer. |
| `--enforce-scope` | Changed files are outside the scope set with `aiqa scope set`, or aiqa cannot check the scope. No scope: passes. |
| `--enforce-repo-binding` | You run the command from another repo or branch than the task declares, or aiqa cannot check it. |
| `--require-clean-worktree` | The task repo has uncommitted or untracked files. Ignored files do not count. |
| `--require-verification-success` | No `aiqa verify` run with exit code 0 against the current HEAD. |
| `--require-human-approval` | No current `approved` review by a principal of type `human`. |

Each refusal names the command that turns its gate off. An operator can always turn a gate off.

Notes:

- `--require-verification-success` reads only local `aiqa verify` runs. It does not read CI.
  Verification results sent over the API are stored as untrusted. Runs from before this rule have
  an unknown origin; run them again locally.
- In local mode every caller is the `local-operator` principal, which has the type `human`. Locally,
  `--require-human-approval` only checks that a current approval exists. It becomes a real control
  in service mode, where an agent signs in with an agent token.
- Tasks that an agent or service principal creates get default gates from their risk level (`low`,
  `medium`, `high`, `regulated`; each level adds gates). Tasks from `aiqa new` get no policy.

## Scope

Record the files a task may change. `--enforce-scope` then checks the diff against it.

```sh
aiqa scope set QA-0001 --files "src/login.ts,test/login.test.ts"
aiqa scope set QA-0001 --glob "src/export/**"
aiqa scope show QA-0001
```

## Leases

A lease is a renewable hold on a task. It stops two agents from working on the same task.

```sh
aiqa lease acquire QA-0001 --json        # returns a lease id and a token
aiqa lease heartbeat <lease-id> --token <token>
aiqa lease release <lease-id> --token <token>
aiqa lease list --active
aiqa lease force-release <lease-id> --reason "worker crashed"
```

Pass the token to `aiqa move <id> in_progress --lease-token <token>`. A lease expires when the agent
stops sending heartbeats.

## Zones

A zone groups tasks for access control. Tokens grant zones. A task is in `local` by default.

```sh
aiqa new research --project demo --title "..." --description "..." --zone team-a
aiqa zone set QA-0001 --zone ops
```

Set the zones with `AIQA_ZONES`, a comma-separated list of lowercase names, for example
`AIQA_ZONES=team-a,team-b,ops`. Bun also reads `AIQA_ZONES` from a `.env` file in the working
directory. When the variable is empty, the example zones `personal`, `finance`, `ops`, `team-a` and
`team-b` apply. `local` and `recovered` always exist. A zone that a task already has stays valid. A
wrong entry stops every command with an error.

A zone in the list grants nothing. Token zone grants control every placement and are checked when a
token is minted.

## Duplicate gate

`aiqa new`, `POST /api/tasks`, `POST /api/v1/tasks` and the MCP tool `aiqa_task_create` refuse a task
when an open task of the project is similar (score 30 or more). The refusal (exit code 1, or HTTP
409 with code `duplicate_candidates`) lists the candidates. Run the command again with one decision:

| Flag | API / MCP field | Result |
| --- | --- | --- |
| `--dup-reuse <id>` | `dupReuse` | Creates nothing. Adds the title and description as a comment to the existing task. |
| `--dup-related <id>` | `dupRelated` | Creates the task and links it to the existing task. |
| `--dup-new` | `dupNew` | Creates the task. It is different work. |
| `--dup-dismiss` | `dupDismiss` | Creates the task anyway. |
| `--no-dup-check` | `noDupCheck` | Skips the check, for batch intake. |

`--related-to <id>` also counts as a decision. `aiqa similar --project <p> --title "<t>"` runs the
same check and creates nothing.

### Duplicate metrics

aiqa records each decision as a `dup_review` event when a medium or high match was decided, a
decision flag was given, or `--no-dup-check` skipped the check. Clean intakes record nothing.

```sh
aiqa dup-report --weeks 4 --project demo
aiqa dup-report --since 14d --escape-rate
```

The report shows warnings per 100 intakes, the share of each decision, the `--no-dup-check` share
and the reuse-only decisions (counted separately). `--escape-rate` matches tasks of the window
against tasks closed in the 14 days before. A match is a candidate, not a verdict. A person must
confirm it.

To measure duplicates over time:

1. Each week, take 20 to 30 new tasks per project.
2. Run the report once per project. The report filters by project but does not group.
3. Classify each sample by hand: true duplicate, related but different, or different.
4. Collect one baseline week before a change to duplicate handling. Without it, you cannot compare.
5. Keep the classifier and the threshold the same for the whole comparison.
