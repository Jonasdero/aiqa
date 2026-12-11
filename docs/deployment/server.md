# Server modes and configuration

`aiqa serve` runs the HTTP server for the web UI and the REST API. For a single person on one
computer, `aiqa ui` is enough: it starts a local server when needed. Read this page when you run a
server for several agents or people.

## Choose a mode

```mermaid
flowchart TD
  q1{"Do other computers or several principals need access?"}
  q1 -- no --> local["Local mode: aiqa ui or aiqa serve"]
  q1 -- yes --> svc["Service mode: aiqa serve --mode service"]
  svc --> proxy["Put HTTPS in front, for example Tailscale Serve"]
  proxy --> tokens["Create principals and tokens"]
```

| | Local mode (default) | Service mode |
| --- | --- | --- |
| Start | `aiqa serve` or `aiqa ui` | `aiqa serve --mode service`, or set `AIQA_SERVICE_MODE` |
| Listen address | Loopback only (`127.0.0.1`, `::1`, `localhost`) | `AIQA_BIND_ADDRESS`, default `127.0.0.1` |
| Sign-in | One shared token for the instance | A token per principal (`Authorization: Bearer`) or a signed session cookie |
| Identity | Everyone is `local-operator` | Each principal |
| Admin routes of `/api/v1` | Not available | Available with `admin:*` scopes |

When `--mode service` or `AIQA_SERVICE_MODE` is set, service mode wins. aiqa never reads a token
from a `?token=` query parameter. Send it in the `Authorization: Bearer` header, through the sign-in
form, or (local mode) through the shared-token header or cookie.

## Set up service mode

1. Create a principal and a token. The token shows once; store it in a file.

   ```sh
   aiqa principal add ci-agent --type agent
   aiqa principal list
   aiqa principal token mint <principal-id> --scopes task:read,task:update,task:transition --zones local
   ```

2. Set the environment (see the table below) and start the server:

   ```sh
   export AIQA_ALLOWED_ORIGINS=https://aiqa.<tailnet-host>
   export AIQA_PUBLIC_URL=https://aiqa.<tailnet-host>
   export AIQA_SESSION_SECRET_FILE=/path/to/session-secret
   aiqa serve --mode service --port 3000
   ```

3. Put HTTPS in front. See [Tailscale Serve](tailscale-service.md). For a permanent service, see
   [systemd](systemd.md).
4. On each client, set `AIQA_URL` and `AIQA_TOKEN_FILE`. See
   [Remote CLI](../api/rest-and-remote.md#remote-cli).

## Environment variables

| Variable | Mode | Meaning |
| --- | --- | --- |
| `AIQA_HOME` | all | Workspace folder. Default `~/.aiqa`. |
| `AIQA_ZONES` | all | Comma-separated task zones. See [Zones](../user/governance.md#zones). |
| `AIQA_SERVICE_MODE` | service | Any value except an explicit off value starts service mode. |
| `AIQA_SERVER_TOKEN` | local | Shared token of the local server. Ignored in service mode. |
| `AIQA_BIND_ADDRESS` | all | Listen address. Default `127.0.0.1`. Local mode accepts loopback only. |
| `AIQA_ALLOWED_ORIGINS` | service | Required. Comma-separated allowed `Origin` values. |
| `AIQA_PUBLIC_URL` | service | Required `https://` URL of the instance, unless `AIQA_ALLOW_INSECURE_COOKIES=1`. |
| `AIQA_ALLOW_INSECURE_COOKIES` | service | `1` allows cookies without `Secure` and `__Host-`. Local tests over HTTP only. |
| `AIQA_TRUST_TAILSCALE_HEADERS` | service | `1` or `true` shows Tailscale identity headers as a label. Never used for authorization. Needs the proxy in `AIQA_TRUSTED_PROXY_IPS`. |
| `AIQA_TRUSTED_PROXY_IPS` | service | Comma-separated proxy addresses for forwarded headers. Default loopback. |
| `AIQA_SESSION_SECRET_FILE` | service | Session signing secret, at least 32 bytes. Without it, each start makes a new secret and ends all sessions. |
| `AIQA_BOOTSTRAP_TOKEN_FILE` | service | One-time credential to sign in before any principal token exists. |
| `AIQA_SQLITE_JOURNAL` | all | `delete` turns WAL off at the next start. |
| `AIQA_ACTOR`, `AIQA_SESSION_ID` | all | Actor labels. Not an authenticated identity. |
| `AIQA_SIGNING_KEY_FILE` | all | Reserved for outbox signing. Not built; no effect. |

Client variables (`AIQA_URL`, `AIQA_TOKEN_FILE`, `AIQA_TOKEN`, `AIQA_REMOTE_TIMEOUT_MS`,
`AIQA_REMOTE_MAX_BODY_BYTES`, `AIQA_ALLOW_INSECURE_URL`) belong on the client. See
[REST API and remote CLI](../api/rest-and-remote.md).

## Rate limits behind a proxy

The sign-in limit and the write limit count the real peer address. They never read forwarded
headers. Behind Tailscale Serve, all users arrive from the same loopback address. The sign-in limit
(5 attempts, refilled over 30 seconds) then applies to the whole instance. One wrong token can block
the sign-in of other users for up to 30 seconds. This is intended: security comes before
convenience.

## WAL mode

SQLite uses WAL mode by default in both modes. To turn WAL off:

- Before the next start, set `AIQA_SQLITE_JOURNAL=delete`.
- To change a database that is already in WAL mode now, stop aiqa and run:

  ```sh
  bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); db.exec("PRAGMA journal_mode=DELETE;");' -- ~/.aiqa/aiqa.sqlite
  ```

## Notification outbox

aiqa writes notification events to an outbox in the same transaction as the change.

```sh
aiqa outbox list --pending
aiqa outbox publish --limit 10
aiqa outbox retry OUT-000123
aiqa outbox prune --older-than-days 30
```

The publisher uses a no-op adapter; no network client ships. `prune` deletes only published rows
older than the cutoff (default 30 days). It needs the `admin:policies` scope. No timer runs it.

## Lock recovery

aiqa uses a `.reclaim` folder to stop two processes from recovering a stale lock at the same time.
When a process crashes while it holds that folder, stop all aiqa processes, remove the folder, and
start again.
