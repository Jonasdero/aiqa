# Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `command not found: aiqa` | `bun link` did not run, or the Bun bin folder is not on `PATH`. | Run `bun link` in the checkout. Or run `bun src/cli.ts <command>`. |
| `Cannot mark <id> done:` with a list | The Definition-of-Done gate found missing evidence. | Fix each listed item. See [Governance](governance.md#definition-of-done-gate). |
| `Cannot record a test result: <id> is <status>, not ready_for_manual_test` | `aiqa pass` and `aiqa fail` need `ready_for_manual_test`. | Run `aiqa move <id> ready_for_manual_test` first. |
| `aiqa move` says to use another command | `done`, `manual_test_failed` and `needs_regression` belong to `aiqa done`, `aiqa fail` and `aiqa pass`. | Use the named command. |
| `not part of the <workflow> workflow` | The status does not exist for this task kind. | Pick a status from [Workflow](workflow.md#task-kinds-and-workflows). |
| `aiqa new` prints candidates and creates nothing | The duplicate gate found a similar open task. | Run again with `--dup-reuse <id>`, `--dup-related <id>` or `--dup-new`. |
| `--category must be one of: ...` | `aiqa papercut add` got an unknown category. | Use one of the listed categories. |
| A note or comment is refused | Text lines that start with `- `, `##`, or are exactly `---` would change the Markdown structure. | Write plain sentences or numbered prose. |
| `Another server runs at http://127.0.0.1:4321` | Another program, another workspace, a service-mode server or an old version uses the port. | Stop that server, or run `aiqa ui --port <n>`. |
| `The aiqa server did not start` | The background server failed. | Run `aiqa serve --port <n>` in the foreground to see the error. |
| `not supported in remote mode` | `AIQA_URL` is set and the command is local only. | Unset `AIQA_URL`, or run the command on the server host. |
| A hand edit of `tasks/<id>.md` has no effect | The database is the source of truth. | Run `aiqa import markdown`. |
| `aiqa db doctor` reports a missing projection or drift | A Markdown file is missing or old. | Run `aiqa export markdown`. |
| A lease blocks a task after an agent crashed | The lease is still active. | `aiqa lease list --active`, then `aiqa lease force-release <lease-id> --reason "<why>"`. Or wait until it expires. |
| `aiqa git log` shows nothing | The git audit log is off. | Run `aiqa git init`. Only later changes are committed. |
| The MCP server does not show in Claude Code | Wrong path, or `bun` is not on the `PATH` of Claude Code. | See [MCP](../integrations/mcp.md#troubleshooting). |
| A stuck `.reclaim` folder after a crash | A process crashed during lock recovery. | Stop all aiqa processes, then remove the folder. |
| Sign-in fails for all users for 30 s behind a proxy | The sign-in rate limit counts the proxy address. | Wait 30 seconds. See [Server modes](../deployment/server.md#rate-limits-behind-a-proxy). |

Still stuck? Run the command with `--help`, check `aiqa db doctor`, and open an issue with the
command, the full error text and your Bun version. Remove tokens and personal paths first.
