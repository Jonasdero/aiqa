# Getting started

This guide takes one bug from intake to `done`. It takes about ten minutes. You need
[Bun](https://bun.sh) 1.3 or later and git.

## 1. Install

```sh
git clone <repository-url> aiqa
cd aiqa
bun install --frozen-lockfile --ignore-scripts
bun link            # puts the `aiqa` command on your PATH
aiqa --help         # prints every command
```

Without `bun link`, run `bun src/cli.ts <command>` from the checkout.

## 2. Create the workspace

```sh
aiqa init
aiqa git init       # optional, recommended: a git commit for every change
```

The workspace is `~/.aiqa`. Set `AIQA_HOME` to use another folder, for example a throwaway
workspace for a test: `export AIQA_HOME=$(mktemp -d)`.

```text
~/.aiqa/
├── aiqa.sqlite        # the source of truth
├── tasks/QA-0001.md   # one Markdown file per task, rewritten on every change
├── regressions/       # one Markdown file per regression case
└── .git/              # only after `aiqa git init`
```

## 3. Register a project

All projects share one workspace. A project profile tells aiqa where the code is and which gate
commands to run.

```sh
aiqa project set demo --repo ~/code/demo --test-cmd "bun test" --typecheck-cmd "bun run typecheck"
aiqa project show demo
```

The profile is optional. Without it, `aiqa verify` still runs any command you give it.

## 4. File a task

```sh
aiqa new bug --project demo --title "Login ignores Enter" \
  --description "Pressing Enter in the login form does nothing." \
  --criteria "Enter submits the form;Error text shows for a wrong password" \
  --risk medium
```

aiqa prints the id, for example `QA-0001`. The task starts in `backlog`. Use
`--regression-required` when the fix needs a regression case before `done`.

aiqa refuses a task that looks like an open task of the same project. Read the candidates it prints,
then run the command again with `--dup-reuse <id>`, `--dup-related <id>` or `--dup-new`. See
[Governance](governance.md#duplicate-gate).

## 5. Do the work

```sh
aiqa move QA-0001 ready_for_ai          # hand it to an agent
aiqa context QA-0001 --for implementer  # the brief an agent reads
aiqa move QA-0001 in_progress
# ... change the code ...
aiqa verify QA-0001 --cmd "bun test"    # runs the command and records exit code and output
aiqa move QA-0001 ready_for_manual_test
```

## 6. Test it by hand

Try the change yourself. Then record the result:

```sh
aiqa fail QA-0001 --note "Enter works, but the error text is missing."
```

A failed test moves the task to `manual_test_failed`. Fix the code, move the task back to
`in_progress`, then to `ready_for_manual_test`, and test again:

```sh
aiqa move QA-0001 in_progress
aiqa move QA-0001 ready_for_manual_test
aiqa pass QA-0001 --note "Enter submits. Wrong password shows the error text."
```

A pass moves the task to `ready_for_final_review`, or to `needs_regression` when the task has
`--regression-required`. In that case, add a regression case:

```sh
aiqa regression add QA-0001 --manual --title "Enter submits login" --expected "form submits"
```

## 7. Close it

Check each acceptance criterion (the index is 0-based), then close the task:

```sh
aiqa check QA-0001 --section acceptance --index 0
aiqa check QA-0001 --section acceptance --index 1
aiqa done QA-0001
```

`aiqa done` refuses when evidence is missing and names the missing part:

```text
Cannot mark QA-0001 done:
- acceptance criteria not fully checked (0/1)
```

## 8. Look at the result

```sh
aiqa board --all          # includes done tasks
aiqa show QA-0001         # the full task with history
aiqa git log QA-0001      # every commit for this task (needs `aiqa git init`)
aiqa ui                   # web UI
```

## Next steps

- [Workflow](workflow.md): the daily loop for people and agents
- [Coding agent integration](../integrations/agents.md): teach an agent these commands
- [MCP](../integrations/mcp.md): connect Claude Code or another MCP client
- [Web UI](web-ui.md): views and keys
