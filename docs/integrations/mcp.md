# MCP integration

`aiqa mcp` runs a JSON-RPC MCP server over stdin/stdout. It opens no network listener and adds no
runtime dependency or MCP SDK.

```mermaid
flowchart TB
  client["MCP client, for example Claude Code"] -- "JSON-RPC over stdio" --> mcp["aiqa mcp"]
  mcp -- "AIQA_URL unset: in-process" --> local[("Local workspace")]
  mcp -- "AIQA_URL set: HTTPS + token" --> server["aiqa serve --mode service"]
```

## Set up Claude Code

1. Make sure `aiqa` runs from a shell (`aiqa --help`). If you did not run `bun link`, use
   `bun /absolute/path/to/aiqa/src/cli.ts` in place of `aiqa` below.
2. Add the server for your user, so that it works in every repository:

   ```sh
   claude mcp add --scope user aiqa -- aiqa mcp
   ```

   To use another workspace, add `-e AIQA_HOME=/absolute/path/to/.aiqa` before `--`.
3. Check it:

   ```sh
   claude mcp list
   ```

   The list shows `aiqa` as connected. In a Claude Code session, `/mcp` shows the 15 tools.
4. Ask the agent to search the tasks of a project. It calls `aiqa_task_search`.

The CLI and the MCP server use the same workspace. You can keep using the CLI and the
[skills](agents.md) next to MCP.

## Tools

The adapter exposes exactly these tools:

`aiqa_task_create`, `aiqa_task_get`, `aiqa_task_search`, `aiqa_task_claim_next`,
`aiqa_task_similar`, `aiqa_lease_heartbeat`, `aiqa_lease_release`, `aiqa_task_comment`,
`aiqa_evidence_attach`, `aiqa_verification_record`, `aiqa_review_submit`, `aiqa_task_transition`,
`aiqa_task_complete`, `aiqa_task_links_get`, and `aiqa_task_link_add`.

Arguments mirror the corresponding `/api/v1` JSON payloads. `aiqa_task_similar` is the exception: it
has no `/api/v1` route. It runs the read-only duplicate check of `aiqa similar` (`project`, `title`,
optional `description` and `excludeId`). Task-scoped arguments use `taskId`;
the adapter adds no MCP-only policy fields. `aiqa_task_claim_next` is the MCP name for the existing
`POST /api/v1/tasks/:taskId/claim` operation; selection policy remains in core/API.

## Backend selection and auth

With `AIQA_URL` set, calls use the existing `src/core/remote.ts` transport and send the bearer token
from `AIQA_TOKEN_FILE` (preferred) or `AIQA_TOKEN`. A token is never accepted as a tool argument or
argv value. With `AIQA_URL` unset, calls run the existing v1 handlers in-process against local core;
no HTTP request is made.

Every mutating invocation creates one `Idempotency-Key`; transport retries reuse it, while a new MCP
invocation gets a new key. A lease token is returned only by the claim response, once, as required by
the API contract. Principal tokens are not returned. Explicit MCP review/link reads return the requested
review `findings` and task-link `url`/`metadata`; those fields are excluded from git-committed EVENTS,
but withholding them from an authorized explicit read would make the tools useless. MCP clients control
their own transcripts, outside AIQA's control, so operators must not store secrets in review findings or
link URL/metadata fields. Verification command text and output are redacted before durable storage
and before remote/API/MCP responses, including when verification is recorded through the MCP bridge.

Unexpected failures return a generic message with a request id. Actionable 4xx responses preserve the
server's actionable message. Raw stacks, internal database details, and auth tokens are not returned.

## Forbidden capabilities

The adapter deliberately has no shell execution, SQL execution, arbitrary URL fetch, arbitrary file
read/write, or workflow execution tool. This keeps MCP as a thin invocation surface over core/API
policy and prevents a generic escape hatch from bypassing scopes and zones.

## Client configuration

Other MCP clients use a JSON file. Example for a client that starts the local adapter:

```json
{
  "mcpServers": {
    "aiqa": {
      "command": "bun",
      "args": ["/absolute/path/to/aiqa/src/cli.ts", "mcp"],
      "env": {
        "AIQA_HOME": "/absolute/path/to/.aiqa"
      }
    }
  }
}
```

For remote mode, add `AIQA_URL` and either `AIQA_TOKEN_FILE` or `AIQA_TOKEN` to `env`; prefer the
file form so the credential does not appear in process arguments or shell history.

## Repository scope and bounds

`aiqa_task_create.repo` must resolve inside `process.cwd()` by default. Operators may set
`AIQA_MCP_REPO_ROOTS` to an OS path-delimiter-separated allow-list; each supplied repo is resolved
with `realpath` before containment is checked, so `..` traversal and symlinks resolving outside an
allowed root are rejected. MCP input lines are capped at 1 MiB, invocation-key reuse is bounded, and
serialized tool results use the `AIQA_REMOTE_MAX_BODY_BYTES` cap (10 MiB by default).

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| The server shows as failed in `claude mcp list` | Run the configured command in a shell. Use absolute paths. Make sure `bun` is on the `PATH` that Claude Code uses. |
| The tools show tasks of another workspace | Set `AIQA_HOME` in the server `env` block or with `-e`. |
| `aiqa_task_create` refuses the `repo` value | The repository must be inside the working directory of the server. Set `AIQA_MCP_REPO_ROOTS`. |
| Remote calls fail with an HTTPS error | Use an `https://` `AIQA_URL`. See [Tailscale Serve](../deployment/tailscale-service.md). |
