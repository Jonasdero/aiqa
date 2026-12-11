<h1 align="center">aiqa</h1>

<p align="center">A governed task ledger for AI coding agents. Nothing reaches <code>done</code> without evidence.</p>

<p align="center">
  <a href="docs/user/getting-started.md"><strong>Get started</strong></a> ·
  <a href="docs/user/workflow.md">Workflow</a> ·
  <a href="docs/user/commands.md">Commands</a> ·
  <a href="docs/integrations/agents.md">Agents</a> ·
  <a href="docs/integrations/mcp.md">MCP</a> ·
  <a href="docs/user/troubleshooting.md">Troubleshooting</a>
</p>

aiqa is a kanban board for work that AI agents do. You file a bug or a feature as a task. An agent
claims the task, implements it, and records evidence. A person tests the result. aiqa refuses to
close the task until the acceptance criteria are checked, a test passed, and a regression case
exists when the task needs one. aiqa is one Bun + TypeScript CLI with a SQLite store, a web UI, a
REST API and an MCP server. It has no runtime dependencies.

```mermaid
flowchart TB
  human["You: file a task"] --> agent["Agent: implement and verify"]
  agent --> test["You: manual test"]
  test -- fail --> agent
  test -- pass --> reg["Regression case"]
  reg --> done["aiqa done: gate checks evidence"]
```

## What you get

- **A gate on `done`.** `aiqa done` checks acceptance criteria, the manual test result, regression
  coverage and optional review gates. It refuses and names what is missing.
- **One board for all projects.** One workspace under `~/.aiqa`. Every task has a project. Filter
  by project when you change context.
- **Agent setup in minutes.** Two skills, a rule block and an optional Stop hook teach a coding
  agent the CLI. See [Coding agent integration](docs/integrations/agents.md).
- **MCP server.** `aiqa mcp` speaks MCP over stdio with a fixed tool list. It has no shell, SQL,
  URL fetch or file access tool. See [MCP](docs/integrations/mcp.md).
- **Web UI.** `aiqa ui` opens an inbox of tasks that wait for a person. Keyboard keys pass, fail
  and close tasks. See [Web UI](docs/user/web-ui.md).
- **Audit trail.** Each task has a Markdown file. `aiqa git init` commits every change to git.
- **Multi-agent governance.** Task leases, idempotency keys, independent review, per-task policy
  gates, scoped tokens and zones. See [Governance](docs/user/governance.md).
- **REST API.** Versioned `/api/v1` with an [OpenAPI 3.1 spec](docs/api/openapi.yaml). See
  [REST API and remote CLI](docs/api/rest-and-remote.md).

## Install

aiqa needs [Bun](https://bun.sh) 1.3 or later.

| Step | Command |
| --- | --- |
| Get the code | `git clone <repository-url> aiqa && cd aiqa` |
| Install dev tools | `bun install --frozen-lockfile --ignore-scripts` |
| Put `aiqa` on your `PATH` | `bun link` |
| Check the install | `aiqa --help` |

Without `bun link`, run `bun src/cli.ts <command>` from the checkout.

## First run

1. Create the workspace:

   ```sh
   aiqa init          # creates ~/.aiqa (set AIQA_HOME to use another folder)
   aiqa git init      # optional: commit every change to a git audit log
   ```

2. Tell aiqa where the project lives and how to test it:

   ```sh
   aiqa project set demo --repo ~/code/demo --test-cmd "bun test"
   ```

3. File your first task:

   ```sh
   aiqa new bug --project demo --title "Login ignores Enter" \
     --description "Pressing Enter in the login form does nothing." \
     --criteria "Enter submits the form"
   ```

   aiqa prints the new id, for example `QA-0001`. The task starts in `backlog`.

4. Open the board:

   ```sh
   aiqa board         # text board in the terminal
   aiqa ui            # web UI; starts the local server when it is not running
   ```

5. Hand the task to an agent with `aiqa move QA-0001 ready_for_ai`, or work it yourself.
   [Getting started](docs/user/getting-started.md) walks through the full loop to `done`.

## How it works

```mermaid
flowchart TB
  cli["aiqa CLI"] --> core["Core commands"]
  ui["Web UI"] --> server["aiqa serve"]
  mcpc["MCP client"] --> mcp["aiqa mcp (stdio)"]
  http["REST client"] --> server
  server --> core
  mcp --> core
  core --> db[("SQLite store")]
  core --> md["Markdown file per task"]
  md --> git["Git audit log (optional)"]
```

The SQLite store is the source of truth. Every write also updates a Markdown file per task. The CLI,
the web UI, the REST API and the MCP server all call the same core commands. See
[Architecture](docs/architecture/overview.md).

## Documentation

**Use aiqa**

- [Getting started](docs/user/getting-started.md): install, first project, first task, first `done`
- [Workflow](docs/user/workflow.md): task kinds, statuses, the daily loop for people and agents, papercuts
- [Web UI](docs/user/web-ui.md): views, keys, how `aiqa ui` starts the server
- [Command reference](docs/user/commands.md): every command grouped by purpose
- [Governance](docs/user/governance.md): Definition of Done, review, policy gates, leases, zones, duplicates
- [Troubleshooting](docs/user/troubleshooting.md): common errors and fixes

**Connect agents and tools**

- [Coding agent integration](docs/integrations/agents.md): skills, rule block, Stop hook
- [MCP](docs/integrations/mcp.md): MCP server and Claude Code setup
- [GitHub Issues sync](docs/integrations/github.md)
- [n8n](docs/integrations/n8n.md)
- [REST API and remote CLI](docs/api/rest-and-remote.md)

**Run a server**

- [Server modes and configuration](docs/deployment/server.md)
- [systemd](docs/deployment/systemd.md)
- [Tailscale Serve](docs/deployment/tailscale-service.md)
- [Backup, restore and recovery](docs/deployment/backup-and-restore.md)

**Internals**

- [Architecture](docs/architecture/overview.md)
- [Threat model](docs/security/threat-model.md) and [secrets](docs/security/secrets.md)
- [Architecture decisions](docs/adr/0001-epics-subtasks-hierarchy.md)

## Contributing

1. Open an issue that describes the problem before a large change.
2. Keep a pull request small and focused on one change.
3. Run the gate before you push. CI runs the same three commands:

   ```sh
   bun run typecheck
   bun run lint
   bun test
   ```

4. Add no runtime dependency.

## License

[MIT](LICENSE).
