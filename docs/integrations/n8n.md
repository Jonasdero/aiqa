# n8n integration

n8n is an external client of aiqa. aiqa has no n8n-specific code, and the core never branches on a
vendor name. aiqa stays the source of truth.

```mermaid
sequenceDiagram
  participant N as n8n workflow
  participant A as aiqa /api/v1
  N->>A: GET task (read version)
  N->>A: PATCH task, Idempotency-Key, expectedVersion
  alt version matches
    A-->>N: 200 with the new version
  else another writer changed the task
    A-->>N: 409
    N->>A: GET task again, then decide
  end
```

## Write to aiqa from n8n

1. Create a principal with the fewest scopes the workflow needs, and mint a token. See
   [Server modes](../deployment/server.md#set-up-service-mode).
2. In the n8n HTTP Request node, send the token as `Authorization: Bearer <token>`. Store it as an
   n8n credential, not in the node.
3. Send a new `Idempotency-Key` for each logical change.
4. Send `expectedVersion` with each update. On 409, read the task again and decide.

The routes are in [openapi.yaml](../api/openapi.yaml). An n8n agent can also use the
[MCP server](mcp.md).

## Read events from aiqa

n8n fits as a consumer of the notification outbox:

- process events that carry metadata only;
- remove duplicates by outbox id or idempotency key, because delivery is at least once;
- mark an event published only after the n8n step succeeded.

The shipped `aiqa outbox publish` uses a no-op adapter. A production n8n consumer is not built.
