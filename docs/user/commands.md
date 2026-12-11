# Command reference

This page groups the commands by purpose. `aiqa --help` prints the full syntax of every command.
`aiqa <command> --help` prints one command. Add `--json` to a read command when a program reads the
output.

## Workspace and projects

| Command | Purpose |
| --- | --- |
| `aiqa init` | Create the workspace (`~/.aiqa`, or `AIQA_HOME`). |
| `aiqa git init` | Commit every change to a git audit log in the workspace. |
| `aiqa project set <name> --repo <path> [--branch <b>] [--test-cmd <c>] [--typecheck-cmd <c>] [--build-cmd <c>] [--default-risk <level>] [--github <owner/repo\|off>]` | Create or change a project profile. |
| `aiqa project list` / `show <name>` / `delete <name> [--yes]` | Read or delete profiles. |
| `aiqa template set --project <p> --type <kind> --risk <r> [--criteria "a;b"] [--testplan "a;b"] [--regression-required]` | Default criteria and test plan for new tasks. |
| `aiqa template show --project <p> --type <kind> --risk <r>` | Show a template. |

## Intake

| Command | Purpose |
| --- | --- |
| `aiqa new <kind> --project <p> --title <t> --description <d> [--risk <r>] [--criteria "a;b"] [--regression-required]` | File a task. Kinds: see [Workflow](workflow.md#task-kinds-and-workflows). |
| `aiqa new ... [--role epic] [--parent <id>] [--related-to <id>] [--zone <z>]` | Epics, subtasks, relations, zones. |
| `aiqa similar --project <p> --title <t> [--description <d>]` | Duplicate check that creates nothing. |
| `aiqa criteria add <id> <words>` / `aiqa testplan add <id> <words>` | Add a criterion or a test plan step. |
| `aiqa papercut add --category <c> --project <p> --message <m>` | Log workflow friction. |

## Status changes

| Command | Purpose |
| --- | --- |
| `aiqa move <id> <status> [--lease-token <t>] [--force]` | Change the status. Not for `done`, `manual_test_failed`, `needs_regression`. |
| `aiqa pass <id> [--note <text>]` | Record a passed manual test. |
| `aiqa fail <id> [--note <text>] [--category <c>]` | Record a failed manual test. |
| `aiqa regression add <id> (--manual \| --command "<cmd>") --title <t> [--expected <x>]` | Add a regression case. |
| `aiqa done <id>` | Close the task through the Definition-of-Done gate. |
| `aiqa check <id> --section <acceptance\|test-plan> --index <n>` | Toggle a checkbox (0-based). |
| `aiqa mv <id> [<id>...] --project <name>` | Move tasks to another project. |
| `aiqa delete <id> [--cascade] [--yes]` | Delete a task. |

## Evidence and review

| Command | Purpose |
| --- | --- |
| `aiqa verify <id> --cmd "<shell command>"` | Run a command and record exit code and redacted output. |
| `aiqa attach <id> [--file <path>] [--caption <text>]` | Attach a file, or the clipboard image. |
| `aiqa evidence list <id>` | List attached evidence. |
| `aiqa comment <id> <words>` | Add a comment. |
| `aiqa review submit <id> --verdict <approved\|changes_requested\|rejected> [--findings <text>]` | Record a review. |
| `aiqa review list <id>` | List reviews with `CURRENT` or `STALE`. |
| `aiqa policy set <id> --<gate>[=true\|false]` / `policy show <id>` | Per-task gates. See [Governance](governance.md#policy-gates). |
| `aiqa scope set <id> [--files "a,b"] [--glob "src/**"]` / `scope show <id>` | Files a task may change. |

## Read and plan

| Command | Purpose |
| --- | --- |
| `aiqa board [--project <p>] [--all]` | Board by status. Hides `done` and `archived` without `--all`. |
| `aiqa list [--status <s>] [--project <p>] [--all]` | List tasks. |
| `aiqa show <id>` | One task with history. |
| `aiqa search <term> [--project <p>] [--all]` | Search. |
| `aiqa next --role <implementer\|tester\|reviewer> [--project <p>]` | Next task for a role. |
| `aiqa context <id> --for <role>` | Brief for an agent in that role. |
| `aiqa stats [--project <p>] [--cycle-time]` | Counts by status and project. |
| `aiqa recent --closed --since <Nd\|Nh>` | Recently closed tasks. |
| `aiqa priority <id> [<rank>] [--top] [--bottom]` / `aiqa reorder [--apply <ids>]` | Priority. |
| `aiqa depends add\|remove <id> --on <otherId>` | Dependencies. |
| `aiqa link <id> --parent <id>` / `--detach` / `--related <id>` | Internal relations. |
| `aiqa link add\|list\|rm <id> ...` | References to external systems. |
| `aiqa dup-report [--weeks <N>] [--since <Nd>] [--escape-rate]` | Duplicate metrics. |
| `aiqa papercut list` / `digest` / `resolve <id>` / `ignore <id>` / `promote <id>` | Work with papercuts. |

## History and maintenance

| Command | Purpose |
| --- | --- |
| `aiqa git log [id]` / `git diff [id]` | History of the workspace or one task. |
| `aiqa git restore <id> --from <commit>` | Restore the editable fields of a task from a commit. |
| `aiqa git snapshot` | Commit the current state. |
| `aiqa db doctor` | Check database integrity and Markdown drift. |
| `aiqa db migrate [--force --yes]` | Rebuild the database from the Markdown files. See [Backup](../deployment/backup-and-restore.md#recovery-from-markdown-only). |
| `aiqa export markdown` | Write every Markdown file again from the database. |
| `aiqa import markdown` | Read hand-edited Markdown files into the database. |

## Server, agents and integrations

| Command | Purpose |
| --- | --- |
| `aiqa ui [--port <n>] [--no-open]` | Open the web UI. See [Web UI](web-ui.md). |
| `aiqa serve [--port <n>] [--open] [--mode local\|service]` | Run the server in the foreground. |
| `aiqa mcp` | Run the MCP server over stdio. See [MCP](../integrations/mcp.md). |
| `aiqa github sync --project <p> [--dry-run]` / `github unlink <id>` | GitHub Issues sync. See [GitHub](../integrations/github.md). |
| `aiqa lease acquire\|heartbeat\|release\|abandon\|force-release\|list` | Task leases. |
| `aiqa principal add\|list\|disable` / `principal token mint\|list\|revoke` | Principals and tokens for service mode. |
| `aiqa zone set <id> --zone <z>` | Change the zone of a task. |
| `aiqa outbox list\|publish\|retry\|prune` | Notification outbox. |
