# Architecture

aiqa is one Bun + TypeScript program. All entry points call the same core functions, so the rules
are the same for a person at the terminal, the web UI, a REST client and an MCP client.

```mermaid
flowchart TB
  subgraph clients["Entry points"]
    cli["aiqa CLI (src/cli.ts)"]
    web["Web UI (src/server/ui)"]
    rest["REST client"]
    mcpc["MCP client"]
  end
  subgraph server["aiqa serve (src/server)"]
    legacy["/api: web UI routes"]
    v1["/api/v1: versioned API"]
  end
  mcp["aiqa mcp (src/mcp), stdio"]
  core["Core commands (src/commands, src/core)"]
  db[("SQLite: aiqa.sqlite")]
  md["Markdown: tasks/*.md, regressions/*.md"]
  git["Git audit log (aiqa git init)"]

  cli --> core
  web --> legacy
  rest --> v1
  mcpc --> mcp
  mcp -- "local: in-process" --> v1
  mcp -- "AIQA_URL set: HTTPS" --> v1
  cli -- "AIQA_URL set: HTTPS" --> v1
  legacy --> core
  v1 --> core
  core --> db
  core --> md
  md --> git
```

## Data

| Item | Location | Role |
| --- | --- | --- |
| SQLite store | `$AIQA_HOME/aiqa.sqlite` | Source of truth: tasks, events, reviews, leases, policies, principals. |
| Task files | `$AIQA_HOME/tasks/<id>.md` | Markdown copy of each task. aiqa writes it on every change. |
| Regression files | `$AIQA_HOME/regressions/` | Markdown copy of each regression case. |
| Git audit log | `$AIQA_HOME/.git` | After `aiqa git init`: one commit for each change. |

`AIQA_HOME` defaults to `~/.aiqa`. The Markdown files are a projection. aiqa reads them back only
with `aiqa import markdown` or `aiqa db migrate`.

SQLite runs in WAL mode. The `aiqa.sqlite-wal` and `aiqa.sqlite-shm` files belong to the open
database. They are not backups. The `.gitignore` from `aiqa git init` excludes them. See
[Backup](../deployment/backup-and-restore.md) and [Server modes](../deployment/server.md#wal-mode).

## Write path

```mermaid
sequenceDiagram
  participant C as Caller (CLI, UI, API, MCP)
  participant K as Core command
  participant L as Lock
  participant S as SQLite
  participant M as Markdown file
  participant G as Git audit log
  C->>K: command with arguments
  K->>L: take the mutation lock
  K->>K: check workflow, gates, lease, version
  K->>S: write task and event
  K->>M: write the task Markdown file
  K->>G: commit under the git lock (when git init ran)
  K-->>C: result or error
```

The mutation lock serializes all writes in a workspace. A second lock serializes git commits. aiqa removes secrets from text before it stores the
text, before it sends it over the API, and in MCP results.

## Server modes

`aiqa serve` runs in local mode or service mode. Local mode listens on loopback with one shared
token; that token cannot use the admin routes of `/api/v1`. Service mode accepts many principals,
each with its own scoped token. See [Server modes and configuration](../deployment/server.md).

## Related pages

- [Workflow](../user/workflow.md): statuses and transitions
- [Governance](../user/governance.md): gates, review, leases, zones
- [REST API and remote CLI](../api/rest-and-remote.md)
- [Threat model](../security/threat-model.md)
