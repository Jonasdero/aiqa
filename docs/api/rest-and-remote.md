# REST API and remote CLI

`aiqa serve` exposes a versioned REST API under `/api/v1`. The CLI and the MCP server can use it as
a remote backend. The full contract is in [openapi.yaml](openapi.yaml).

## The `/api/v1` surface

The API covers health, task and event reads with cursor pages, task create, update and transition,
comments, evidence, verifications, completion, leases, reviews, projects and principal
administration.

- Each route declares its required scope and its idempotency mode in `src/server/api-v1.ts`.
- Send a token as `Authorization: Bearer <token>`, or use a session cookie from the sign-in form.
- Task cursors use the task sequence number and event row ids. A page has at most 100 items.
- `principal token mint` returns the raw token once. Principal reads never return token material.
- Writes with `expectedVersion` fail with 409 when another writer changed the task first. Read the
  task again and retry.

## Idempotent retries

Mutating `/api/v1` routes, for example `POST /api/v1/tasks/:id/claim`, accept an `Idempotency-Key`
header. Some routes require it. A retry with the same key and the same body returns the first
response. The write does not run twice.

```mermaid
sequenceDiagram
  participant C as Client
  participant S as aiqa server
  C->>S: POST claim, Idempotency-Key K
  S--xC: response lost
  C->>S: POST claim, same key K, same body
  S-->>C: first response again (no second lease)
```

Rules:

- Use a new random key for each operation, for example `crypto.randomUUID()`. All local callers
  share the `local-operator` principal. Two local processes with the same key get each other's
  response, including a raw lease token.
- Error responses are replayed for the same key too.
- When the server stops before it records a response, the key stays pending, also after its TTL.
  A retry returns 409, because the write may have happened. Check the result of the operation
  before you use a new key.
- The server keeps the raw token of a lease claim in memory only. After a restart, a replay of the
  claim returns 409 `lease_claim_replay_unavailable`. Send the claim again with a new key. In service
  mode, the principal that holds the lease gets a new token for the same lease, and the old token
  stops working. A later claim by the same principal also ends the replay of earlier claim keys for
  that lease. Another principal gets 409 `lease_held`. In local mode, a second claim always gets 409
  `lease_held`; wait for the lease to expire, or run `aiqa lease force-release`.

## Remote CLI

Set `AIQA_URL` to run the CLI against a server. Remote mode never opens the local SQLite file.

```sh
export AIQA_URL=https://aiqa.<tailnet-host>
export AIQA_TOKEN_FILE=/run/credentials/aiqa-token
aiqa list --json
aiqa show QA-0001 --json
aiqa lease acquire QA-0001 --json
```

- `AIQA_TOKEN_FILE` wins over `AIQA_TOKEN`. aiqa trims trailing whitespace. Never pass a token as a
  command-line flag.
- Remote commands: task list, show, new, move, done and comment; evidence; verification records;
  leases; reviews; external links; project list; principal and token administration.
- Other commands fail with `not supported in remote mode`. `aiqa next` is local only, because the
  API claims a named task and does not select one.

### URL and size rules

- Use `https://` for every host except `localhost`, `127.0.0.1` and `::1`.
- `AIQA_ALLOW_INSECURE_URL=1` allows plain HTTP to other hosts. The token then crosses the network
  in clear text, and aiqa prints a warning.
- aiqa refuses URLs with embedded credentials and schemes other than HTTP and HTTPS.
- A request times out after 30 seconds. A response body has at most 10 MiB. Change the limits with
  `AIQA_REMOTE_TIMEOUT_MS` and `AIQA_REMOTE_MAX_BODY_BYTES`.

### What remote output leaves out

Remote JSON has the task hierarchy and reviews. It leaves out dependencies, related tasks,
verification runs, attempts, scope, `blocked` and `childProgress`, because `/api/v1` has no read
route for them. aiqa does not invent these fields. Command output from verifications passes the
secret redactor before it leaves the server.

## Clients

- [MCP](../integrations/mcp.md): the same operations as MCP tools
- [n8n](../integrations/n8n.md): calls from an n8n HTTP Request node
