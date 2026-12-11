# AIQA with systemd

Run AIQA as a dedicated account, bind it to loopback, and supply secrets through systemd credentials.

```ini
[Unit]
Description=AIQA work ledger service
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=aiqa
Group=aiqa
WorkingDirectory=/opt/aiqa
ExecStart=/usr/bin/env bun /opt/aiqa/src/cli.ts serve --mode service --port 3000
Restart=on-failure
RestartSec=5s
StateDirectory=aiqa
CacheDirectory=aiqa
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
NoNewPrivileges=true
RestrictSUIDSGID=true
LockPersonality=true
MemoryDenyWriteExecute=true
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
ReadWritePaths=/var/lib/aiqa /var/cache/aiqa
LoadCredential=session:/etc/aiqa/credentials/session
LoadCredential=bootstrap:/etc/aiqa/credentials/bootstrap
Environment=AIQA_HOME=/var/lib/aiqa
Environment=AIQA_BIND_ADDRESS=127.0.0.1
Environment=AIQA_ALLOWED_ORIGINS=https://aiqa.<tailnet-host>
Environment=AIQA_PUBLIC_URL=https://aiqa.<tailnet-host>
Environment=AIQA_SESSION_SECRET_FILE=/run/credentials/aiqa.service/session
Environment=AIQA_BOOTSTRAP_TOKEN_FILE=/run/credentials/aiqa.service/bootstrap
Environment=AIQA_TRUSTED_PROXY_IPS=127.0.0.1,::1

[Install]
WantedBy=multi-user.target
```

The example uses `/opt/aiqa` as the deployment checkout. Keep the code there (or another path visible
under `ProtectHome=true`); a checkout under `/home` is not a valid systemd deployment path
for this unit because `ProtectHome=true` hides `/home`. Create the `aiqa` user/group and install the
unit as `aiqa.service`; never run the daemon as root. `StateDirectory=aiqa` creates `/var/lib/aiqa`,
and `AIQA_HOME` makes it the authoritative store.

`LoadCredential=` is preferred. systemd exposes each named credential read-only under
`/run/credentials/aiqa.service/`; AIQA reads `/run/credentials/aiqa.service/session` from
`AIQA_SESSION_SECRET_FILE` and `/run/credentials/aiqa.service/bootstrap` from
`AIQA_BOOTSTRAP_TOKEN_FILE`. File credentials avoid routine exposure through process environments,
status output, and child-process inheritance. Protect the source files and state directory: host users
who can read them are inside the local trust boundary.

Use SOPS with age recipients for deployment-time secret management: keep encrypted source material,
decrypt during provisioning into root-owned credential source files, and let systemd project them with
`LoadCredential=`. Never check plaintext PATs, session secrets, or bootstrap tokens into this repo or
unit file.

Hardening rationale: `ProtectSystem=strict` plus `ReadWritePaths` narrows writes; `PrivateTmp` and
`PrivateDevices` isolate host resources; `NoNewPrivileges`, `ProtectKernel*`, `ProtectControlGroups`,
`RestrictSUIDSGID`, `LockPersonality`, and `MemoryDenyWriteExecute` reduce post-compromise options.
Do not set `AIQA_BIND_ADDRESS=0.0.0.0` for Tailscale Serve.

## Service-mode environment reference

| Variable | Meaning | Default/requirement |
|---|---|---|
| `AIQA_HOME` | SQLite/projection/events/lock workspace | `~/.aiqa` |
| `AIQA_SERVICE_MODE` | Enables service mode | unset/local; `--mode service` also enables it |
| `AIQA_SERVER_TOKEN` | Shared token for the loopback local-mode server | Local-mode-only; ignored in service mode |
| `AIQA_BIND_ADDRESS` | Listen interface | `127.0.0.1`; non-loopback rejected in local mode |
| `AIQA_ALLOWED_ORIGINS` | Comma-separated allowed browser origins | Required, non-empty in service mode |
| `AIQA_PUBLIC_URL` | Public URL for cookie policy | `https://...` required in service mode unless insecure cookies are explicit |
| `AIQA_ALLOW_INSECURE_COOKIES` | Plain-HTTP cookie opt-out | Only `1`; local testing only |
| `AIQA_TRUST_TAILSCALE_HEADERS` | Display-only Tailscale labels | `false`; `1`/`true` enables, with proxy allowlist |
| `AIQA_TRUSTED_PROXY_IPS` | Immediate proxy peer IPs | `127.0.0.1,::1` |
| `AIQA_SESSION_SECRET_FILE` | Persisted session-signing secret | At least 32 bytes. Unset generates a new per-process secret |
| `AIQA_BOOTSTRAP_TOKEN_FILE` | One-time bootstrap credential | Optional in service mode |
| `AIQA_SQLITE_JOURNAL` | Journal override | `delete` skips WAL conversion; otherwise WAL |
| `AIQA_ACTOR` / `AIQA_SESSION_ID` | Advisory actor/session labels | Not authenticated identity |
| `AIQA_SIGNING_KEY_FILE` | Reserved outbox-signing setting | Not implemented; no effect |

Client-only variables (`AIQA_URL`, `AIQA_TOKEN_FILE`/`AIQA_TOKEN`, `AIQA_REMOTE_TIMEOUT_MS`,
`AIQA_REMOTE_MAX_BODY_BYTES`, and `AIQA_ALLOW_INSECURE_URL=1`) belong in the remote consumer, not this
unit.
