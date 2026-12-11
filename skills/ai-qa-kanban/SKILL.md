---
name: ai-qa-kanban
description: manage ai-driven software development, manual testing, bug intake, regression tracking, and acceptance workflows through the local `aiqa` CLI (a SQLite-backed QA kanban with a git audit log). use when the user has fast-switching project contexts, asks to organize features or bugs for ai implementation, wants tickets/checklists/test plans, reports manual test results, asks what is ready for testing, asks what changed, or needs a controlled loop for implementation, adversarial review, manual acceptance, and regression coverage across multiple repositories or projects.
---

# AI QA Kanban (backed by the `aiqa` CLI)

Use this skill to turn AI-driven development into a controlled acceptance workflow. **The source of truth is the local `aiqa` CLI** — a SQLite store with git-versioned Markdown projections as the audit trail. **Drive every change and every query through `aiqa` subcommands; never hand-create or hand-move Markdown files as storage.** The one narrow exception (a body edit that no command covers) is spelled out under "Editing a task body".

## Core Principle

Never treat "fixed" as "done". A change is done only after acceptance criteria, manual test evidence, and (when required) regression coverage are recorded. `aiqa done` enforces this in code and will refuse otherwise — do not try to route around it.

The rule block in `docs/integrations/agents.md` belongs in the global instruction file of the agent. It tells every agent to file tickets for reported bugs, features and test results and to log friction via `aiqa papercut add`, in every repo, without being asked. Agents load this skill only to create or change tickets beyond those commands. Keep that rule block and this skill in sync.

### Task kinds and workflows

Every task has a **kind**, fixed at `aiqa new`. The kind routes the task to one of 5 **workflows** (pipelines of statuses) — you never pick a workflow directly.

| workflow | kinds | pipeline (exact `aiqa` status strings — underscores, not hyphens) |
|---|---|---|
| `development` | `bug`, `feature`, `regression` | `backlog -> ready_for_ai -> in_progress -> ready_for_manual_test -> manual_test_failed -> needs_regression -> ready_for_final_review -> done` |
| `general` | `research`, `maintenance`, `review`, `decision`, `personal` | `backlog -> ready_for_ai -> in_progress -> ready_for_final_review -> done` |
| `communication` | `communication` | `backlog -> ready_for_ai -> in_progress -> ready_for_final_review -> done` |
| `finance` | `finance` | `backlog -> ready_for_ai -> in_progress -> ready_for_final_review -> done` |
| `operations` | `operations` | `backlog -> ready_for_ai -> in_progress -> verifying -> rolled_back -> ready_for_final_review -> done` |

`blocked` and `archived` apply to every workflow, outside any one pipeline's normal path. Use `blocked` when progress requires missing data, access, test data, or a product decision.

Only `development` has a manual-test loop. `ready_for_manual_test`/`manual_test_failed`/`needs_regression` don't exist in the other four workflows, so `aiqa pass`/`aiqa fail` are structurally unreachable there — those kinds go straight from `in_progress` to `ready_for_final_review`. `aiqa move <id> <status>` rejects a status outside the task's own workflow with an explicit "not part of the `<workflow>` workflow" error; pick a legal status instead of retrying the same one.

## Setup and Workspace

`aiqa` uses ONE global workspace (`~/.aiqa`, overridable via `AIQA_HOME`). Projects are **not** separate workspaces — every task carries a `project` field, and you filter by it. This is what makes fast context-switching work. Always pass `--project <name>` on intake and filter reads with `--project <name>`.

Assume `aiqa` is invoked as `aiqa` (or `bun run src/cli.ts` from the repo). If a workspace does not exist yet:

```bash
aiqa init          # creates ~/.aiqa and the SQLite store
aiqa git init      # OPTIONAL but recommended: turns the workspace into a git audit log
```

To answer "what changed" later, the git audit log must have been initialized. Recommend `aiqa git init` once, early.

Bind each project to its repo and gate commands once, early too: `aiqa project set <name> --repo <path> [--branch <b>] [--test-cmd "<c>"] [--typecheck-cmd "<c>"] [--build-cmd "<c>"] [--default-risk <level>]`. Without a profile, `aiqa verify` still works on any ad-hoc command, but the project has nothing to run its own gates against and `aiqa new` has no project default risk to fall back on.

`aiqa ui` opens the web UI (Inbox, Backlog, Board, Activity) and starts the local server in the background when it is not running.

`aiqa` also has `lease`, `principal`, `zone`, `outbox`, `policy`, `serve --mode service`, and `mcp` surfaces — these exist for multi-agent/service setups; ignore unless you are building one.

## How to talk to `aiqa`

- For anything you must **parse**, use `--json`: `aiqa list --json`, `aiqa show <id> --json`, `aiqa next --role <role> --json`, `aiqa search "<term>" --json`.
- For human summaries you can use the plain text of `aiqa board` and `aiqa stats`.
- Kinds are `bug | feature | regression | research | maintenance | review | decision | personal | communication | finance | operations` (11 total — see "Task kinds and workflows" above). Do not default everything to `bug`/`feature`; pick the kind that matches the work, since it determines the workflow.
- Roles are `implementer | tester | reviewer`.
- Risk is a free-text label; use `low | medium | high | regulated` per the defaults below.
- Manual test outcomes are only `pass` or `fail`: `aiqa pass` writes `Result: pass`, `aiqa fail` writes `Result: fail`. There is **no `Result: blocked` test outcome** in this CLI. When a manual test cannot run — missing test data, environment, access, or a pending product decision — do **not** invent a blocked result: move the *ticket* to the `blocked` status (`aiqa move <id> blocked`) and record why with `aiqa comment <id> "blocked: <reason>"`. A `blocked` ticket status and a `blocked` test result are different things; only the former is representable, and it is the correct one here.
- `aiqa pass <id>` and `aiqa fail <id>` both throw unless the ticket's current status is **exactly** `ready_for_manual_test` — move it there first (`aiqa move <id> ready_for_manual_test`) or the command errors out.
- Free-text fields you write by hand — `aiqa fail --note "..."`, `aiqa pass --note "..."`, `aiqa comment <id> "..."` — reject any line that starts with `- ` (a bulleted list), starts with `##`, or is exactly `---`, because those would forge Markdown structure inside the stored body. Write repro steps, evidence, and comments as numbered prose ("1. Open the report. 2. Export it.") or plain sentences, never as a `-`/`##`/`---` line.

### Command map (memorize this — it replaces all hand-editing)

| Intent | Command |
|---|---|
| Intake a task (any of the 11 kinds) | `aiqa new <kind> --project <p> --title "<t>" --description "<d>" [--risk <r>] [--repo <url>] [--branch <b>] [--regression-required]` (prints the new `QA-####` id; starts in `backlog`; `--regression-required` only matters for `development`-workflow kinds) |
| Hand work to the AI implementer | `aiqa move <id> ready_for_ai` |
| Mark implementation started / other transitions | `aiqa move <id> <status> [--lease-token <t>] [--force]` (any status except `done`; `done` is gated — use `aiqa done`. It silently ignores every other flag, so never expect e.g. `--regression-required` to take effect here) |
| Record a PASSED manual test | `aiqa pass <id> --note "<evidence>"` (auto-routes to `needs_regression` if `regression_required`, else `ready_for_final_review`) |
| Record a FAILED manual test | `aiqa fail <id> --note "<observed failure>"` (moves to `manual_test_failed`) |
| Add regression coverage | `aiqa regression add <id> (--manual \| --command "<cmd>") --title "<t>" [--expected "<x>"]` (promotes `needs_regression` -> `ready_for_final_review`) |
| List regressions | `aiqa regression list` |
| Close a ticket (fully gated) | `aiqa done <id>` |
| Add a comment / note | `aiqa comment <id> "<text>"` |
| Tick an acceptance criterion or a test-plan step | `aiqa check <id> --section <acceptance\|test-plan> --index <n>` (0-based) |
| Attach evidence (clipboard screenshot, or a file with `--file`) | `aiqa attach <id> [--file <path>] [--caption "<c>"]` |
| Block a ticket | `aiqa move <id> blocked` |
| What's ready to test | `aiqa list --status ready_for_manual_test --json` (optionally `--project <p>`) |
| Next item for a role | `aiqa next --role <implementer\|tester\|reviewer> [--project <p>] --json` |
| Full board | `aiqa board` |
| Open the web UI | `aiqa ui [--port <n>] [--no-open]` |
| Inspect one ticket | `aiqa show <id> --json` |
| Role-scoped context blob for delegation | `aiqa context <id> --for <role>` |
| Search | `aiqa search "<term>" --json` |
| Counts by status/project | `aiqa stats` |
| Reprioritize | `aiqa priority <id> [<rank>\|--top\|--bottom]` / `aiqa reorder --apply <id,id,...>` |
| What changed / history of a ticket | `aiqa git log <id>` / `aiqa git diff <id>` |
| Roll a ticket's projection back to a past commit | `aiqa git restore <id> --from <commit>` (projection + editable fields only; append-only history is not rewound) |
| Record real evidence a command actually passed | `aiqa verify <id> --cmd "<shell command>"` (runs it, records exit code + redacted output as a verification run — use this instead of just asserting "tests pass") |
| Inspect evidence already on a ticket | `aiqa evidence list <id>` |
| Log workflow friction inline (cheap, always allowed) | `aiqa papercut add --category <tool-failure\|documentation\|setup\|flaky-command\|misleading-error\|stale-cache\|workflow> --project <p> --message "<what you tried -> what got in the way>"` |
| Review/resolve logged papercuts | `aiqa papercut list [--project <p>] [--json]` / `aiqa papercut digest [--project <p>]` / `aiqa papercut resolve <id>` / `aiqa papercut ignore <id>` / `aiqa papercut promote <id> [--type bug\|feature]` |
| Bind a project to its repo + gate commands | `aiqa project set <name> --repo <path> [--branch <b>] [--test-cmd "<c>"] [--typecheck-cmd "<c>"] [--build-cmd "<c>"] [--default-risk <level>]` (a project with no profile can't have its done-gates verified) |
| View/list project profiles | `aiqa project show <name>` / `aiqa project list [--json]` |
| Set the default acceptance-criteria / test-plan for a project+kind+risk | `aiqa template set --project <p> --type <kind> --risk <r> [--criteria "line1;line2"] [--testplan "line1;line2"] [--regression-required]` |
| View a template | `aiqa template show --project <p> --type <kind> --risk <r>` |

**Closing a backlog ticket:** `aiqa verify` records evidence only. It never records a test result and never moves status. Run `aiqa move <id> ready_for_manual_test` → `aiqa pass <id> --note "..."` → `aiqa move <id> ready_for_final_review` → `aiqa done <id>`. Criteria: `aiqa new … --criteria "a;b"` seeds them; `aiqa criteria add <id> <plain words>` takes no flags; `aiqa check --index` is 0-based. Verification freshness compares against the task's project repo, and against the aiqa store only when the task has no repo.

**`aiqa new` refuses a likely duplicate.** When an open task of the project is similar, `aiqa new` prints the candidates and creates nothing. Read them, then run the command again with exactly one of: `--dup-reuse <id>` (no new task; your title and description become a comment on the existing task), `--dup-related <id>` (create the task and link it to the existing one), `--dup-new` (create it; it is different work). `aiqa similar --project <p> --title "<t>"` runs the same check and creates nothing.

### Less common commands

- `aiqa db migrate` — import pre-existing `tasks/*.md` projections into SQLite.
- `aiqa db doctor` — integrity + projection-drift check.
- `aiqa export markdown` — rewrite every `tasks/*.md` / `regressions/*.md` projection from the store (the fix `db doctor` tells you to run on projection drift).
- `aiqa new` also takes `[--zone Z] [--role epic] [--parent <id>] [--related-to <id>]` beyond the flags above.
- `aiqa project show <name>` / `aiqa project list [--json]` / `aiqa project delete <name> [--yes]`.

## Ticket content

`aiqa new` generates the ticket body with the standard sections (Context, Acceptance Criteria, Implementation Notes, Manual Test Plan, Test Result, Regression, Comments, Evidence, Links, History). Put the initial narrative in `--description`. When the user gives loose notes, normalize them into a proper `aiqa new` call (concrete title, a real description, correct project and risk) rather than dumping raw text. If facts are missing but the ticket is still useful, write `Unknown:` in the description instead of inventing details.

### Editing a task body (the ONLY time you touch a file)

Acceptance-Criteria and Manual-Test-Plan items live as checkboxes in the task body. Tick them with `aiqa check`, and add items with `aiqa criteria add` / `aiqa testplan add`. For a body edit that no command covers, the store must be reconciled — a raw edit is invisible until then:

1. Edit `~/.aiqa/tasks/<id>.md` (`$AIQA_HOME/tasks/<id>.md` when `AIQA_HOME` is set).
2. Run `aiqa import markdown` to reconcile the edit into SQLite.
3. Only then `aiqa done <id>`.

`aiqa done` re-checks the gate against the reconciled store, so skipping the import means `done` sees stale content. Never treat the file edit alone as the state change.

## Workflow Behavior

### Intake

When the user describes a feature, bug, failed test, or review finding:

1. Extract project, kind (which of the 11 — this decides the workflow), affected component, expected vs actual behavior, risk, and known evidence.
2. `aiqa new <kind> --project ... --title ... --description ...` with the right `--risk` and `--regression-required` when a bug needs regression coverage.
3. State concrete acceptance criteria and a manual test plan in the description (or add them to the body and `aiqa import markdown`). If the project has a matching `aiqa template show --project <p> --type <kind> --risk <r>`, its criteria/testplan prefill the new ticket automatically.
4. Place it in the right status with `aiqa move` (intake lands in `backlog`; move to `ready_for_ai` when it's ready to hand off).

### Implementation Handoff

Before implementation, require the AI implementer to state:

```text
Root cause
Affected files or modules
Fix approach
Behavior that must not change
Test strategy
Regression strategy
Known risks
```

Use `aiqa context <id> --for implementer` to hand the implementer a scoped context blob. If the implementation is already done, switch to review mode and verify against the ticket rather than planning from scratch.

### Ready for Manual Test

Move to `ready_for_manual_test` (`aiqa move <id> ready_for_manual_test`) only when the implementer's response includes:

```text
Summary of changes
Exact manual test steps
Expected result per step
Regression test or regression checklist proposal
Known residual risks
```

Before `aiqa move <id> ready_for_manual_test`, require at least one substantive Acceptance Criteria
item and at least one substantive Manual Test Plan item in the ticket's dedicated fields. Criteria or
steps recorded only in the description do not satisfy this handoff gate, and the bare `- [ ]`
placeholder produced by `aiqa new` does not count.

If either field is empty, populate it before moving the ticket:

```bash
aiqa criteria add <id> "<one verifiable outcome>"       # repeat as needed
aiqa testplan add <id> "<step and expected result>"     # repeat as needed
```

If a verifiable outcome or concrete test step cannot be stated, do not move the ticket to
`ready_for_manual_test`.

### Failed Manual Test

When the user reports a failed manual test:

1. Preserve the exact observed failure — put it in `aiqa fail <id> --note "<failure>"` (this records `Result: fail` in the ticket's Test Result and moves it to `manual_test_failed`).
2. Add reproduction steps and any evidence: `aiqa comment <id> "<repro>"`, `aiqa attach <id> --caption "<what>"`.
3. If reproduction detail is thin, move it back with `aiqa move <id> ready_for_ai`; if it's a distinct new defect, `aiqa new bug ...` a child ticket referencing the parent id in its description.
4. **Regression coverage is not a flag you can flip on an existing ticket.** `regression_required` can ONLY be set at creation time (`aiqa new ... --regression-required`); `aiqa move`/`aiqa regression`/etc. have no way to raise it later, and `aiqa move <id> <status>` silently ignores any extra trailing flags — so `aiqa move <id> needs_regression --regression-required` looks like it worked but records nothing, leaving the done-gate blind. To actually make regression coverage real for an existing ticket, record the coverage in the regression stage: `aiqa move <id> needs_regression`, then `aiqa regression add <id> (--manual | --command "<cmd>") --title "..." --expected "..."` — adding a regression while the ticket is in `needs_regression` auto-promotes it to `ready_for_final_review`. If you want the done-gate itself to *require* a regression (fail `aiqa done` when none exists), that flag must be chosen up front on a fresh `aiqa new ... --regression-required` (e.g. on the child bug), because there is no retroactive `--regression-required`.

### Regression

For every bug found after implementation, require at least one of:

```text
Automated unit/integration/e2e test
Static analysis check
Snapshot test
Manual regression checklist with exact test data
```

Record it with `aiqa regression add <id> --command "<test cmd>" --title "..." --expected "..."` (automated) or `aiqa regression add <id> --manual --title "..." --expected "..."` (manual checklist). For regulated-reporting contexts, a manual regression checklist is acceptable when true automation is impractical, but it must include the exact IDs of the records under test, expected output, and evidence location — put those in `--expected` and follow-up comments.

### Final Review

Use adversarial review before `done` for high-risk, regulated, billing, workflow, data-integrity, or security logic. Record the verdict as a comment:

```text
Verdict: CONFIRMED | NOT CONFIRMED
Reason:
Open gaps:
Required follow-up tickets:
Regression coverage:
```

`aiqa comment <id> "Verdict: ..."`. Only `aiqa done <id>` when CONFIRMED and the gate passes. Do not attempt `done` while any acceptance criterion, failed test, or regression requirement is open — the CLI will refuse, and that refusal is correct.

### Verification (real evidence instead of asserted claims)

Never write "tests pass" as a comment and move on — that is an assertion, not evidence. Run `aiqa verify <id> --cmd "<shell command>"`; it executes the command and records the exit code plus redacted output as a verification run attached to the ticket, which is what a project's done-gate actually checks once `aiqa project set` has bound that project to real test/typecheck/build commands. Use `aiqa evidence list <id>` to see what evidence (verification runs, attachments) a ticket already carries before claiming something was or wasn't checked.

> **Known limit: `aiqa verify` and a project `.env`.** `aiqa verify` passes the environment of the
> `aiqa` process to the command. When `aiqa` runs under Bun in a directory with a `.env` file, Bun
> loads that file first. The command then sees every key of the file, also live API keys, and tests
> that assert unset-environment defaults can fail only under `verify`.
>
> In a repository with a project `.env`, run the gate outside `aiqa verify`, from a shell that has
> not loaded the file, and attach the output:
>
> ```bash
> aiqa attach <id> --file <logfile> --caption "<cmd>, clean environment"
> ```
>
> If `aiqa done` requires a verification run and therefore cannot accept that evidence, do not bypass
> the gate: move the ticket to `blocked` and record why —
> `aiqa move <id> blocked` and `aiqa comment <id> "blocked: no safe aiqa verify evidence, project .env"`.

### Papercuts (log friction, don't stop to fix it)

If working the ticket surfaces workflow/tooling friction — a dead-end command, a flaky test runner, a misleading error, undocumented setup — log it inline and keep going: `aiqa papercut add --category <tool-failure|documentation|setup|flaky-command|misleading-error|stale-cache|workflow> --project <p> --message "<what you tried -> what got in the way>"`. This is cheap and always allowed, even mid-task. Do not use it for ordinary implementation bugs or expected validation failures. Resolving a papercut (`aiqa papercut resolve/ignore/promote`) is separate follow-up work, not something to do inline.

## Response Patterns

Run the concrete `aiqa` command and report its result; do not explain process. For "give me a summary", group as: Ready for manual test / Failed and waiting for fix / Needs regression / Ready for final review / Done recently. `aiqa git log QA-XXXX` is the projection history since `aiqa git init`, not a database backup.

## Role Prompts

### Implementer Prompt

```text
You are the implementation agent for this ticket.
Work only on the ticket scope.
Do not change behavior outside the acceptance criteria.
Read the relevant files before editing.
After implementation, return:
1. changed files and locations
2. why the fix satisfies each acceptance criterion
3. manual test steps
4. regression test or checklist
5. known risks or unsupported cases
```

### Adversarial Reviewer Prompt

```text
You are the adversarial reviewer.
Do not trust the implementation summary.
Read the relevant files fresh.
Verify all acceptance criteria.
Search for same-class bugs at adjacent call sites.
Check false positives, false negatives, missing retry logic, stale/live data leaks, and regression risk.
Return exactly one verdict: CONFIRMED or NOT CONFIRMED.
If NOT CONFIRMED, list required fixes as separate actionable tickets (create them with `aiqa new`).
```

## Risk Defaults

- **Regulated work:** default `--risk regulated` when the change affects validation or verification records, audit trails, or traceability output of a regulated product. Regulated tickets get adversarial final review and a regression checklist with exact IDs.
- **Billing, payments, authentication, deletion or export of data, queueing:** default `--risk high` and require adversarial final review.
- **UI/content-only changes:** default `--risk medium` unless the user states it is production-critical.

## Context Handling

If the user references "the board", "testing loop", "ready for testing", "AI fixed this", "manual test failed", "make a regression", "review this fix", or "what changed", apply this workflow automatically via `aiqa`. If `aiqa` is unavailable in the current environment, still do the full domain work: produce **both** the exact `aiqa` commands you WOULD run **and** the complete normalized ticket content (title, context, acceptance criteria, manual test plan, regression plan, risk) so nothing is lost and the user can run the commands or paste the content once `aiqa` is reachable. Do **not** additionally suggest a file path to save the Markdown at — ticket ids and storage location are minted and owned by `aiqa` (it assigns `QA-####` and writes under `~/.aiqa/tasks/`), so a hand-suggested path would only invite a parallel hand-edited store. Never silently fall back to hand-editing Markdown files as the store.

## Stop audit contract

The optional Claude Code `Stop` hook (`hooks/aiqa-stop-gate.sh`, setup in `docs/integrations/agents.md`) blocks a stop once when, since the last audit point, a write ran and no mutating `aiqa` command ran. It reads tool calls, not their results: a command that `aiqa` refused still counts, so check the result yourself. Writes: Edit/MultiEdit/Write/NotebookEdit, MCP tools named like patch/write/edit, or a Bash command containing `git commit` (other Bash writes such as `sed -i` or heredocs do not count). Read-only commands (`aiqa list`, `aiqa show`, `aiqa papercut list`, `--help`) do not count as an `aiqa` command. The scan starts at the offset saved at the last block; an assistant line that is exactly the audit line resets it, so earlier turns are not re-audited. The gate fails OPEN (no block) on an unreadable, missing, or oversized transcript. After a block it stays silent for `AIQA_STOP_GATE_MIN_INTERVAL` seconds (default 3600). `SubagentStop` is never blocked (a subagent's final reply is its return value to the parent). The gate passes when your final message contains the audit line (`aiqa audit: filed <ID>` or `aiqa audit: nothing to file`) as its own line, at any position. In Agent-SDK hosts (`CLAUDE_CODE_ENTRYPOINT` starts with `sdk-` or `t3-code`, for example `sdk-cli` for `claude -p`) the reason asks for the audit line first and then your previous final report verbatim, because your last message is the deliverable.

The hook's own reason text is short and points here. This is the full checklist it is pointing at:

1. Did this session surface a bug report, feature request, or manual test result with no `aiqa` ticket? File it: `aiqa new <kind> --project <p> --title <t> --description <d>`.
2. Did you hit workflow or tooling friction with no papercut? File it: `aiqa papercut add --category <c> --project <p> --message "<what you tried -> what blocked you>"`.
3. If an `aiqa` write fails because the sandbox refuses it (EPERM on the lock file of the workspace, read-only database): do NOT retry and do NOT block on it. Put the exact commands in your final report under `## aiqa intents`, so that the user or the agent that started you can run them.

If none of these apply, say so explicitly and stop. The hook also mandates the audit line `aiqa audit: filed <ID>` or `aiqa audit: nothing to file` — give it even when nothing applies. Interactive: reply with that one line only. SDK hosts: put it on its own first line, then repeat your final report verbatim.
