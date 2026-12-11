# AIQA threat model

## Trust boundaries

| Boundary | Trust assumption | Controls |
|---|---|---|
| Local CLI/filesystem | A caller who can run `aiqa` or read `AIQA_HOME` controls the host | Filesystem permissions, SQLite transactions, mutation lock, workflow/DoD checks, audit labels |
| Local server/shared token | Loopback operator is trusted; shared token is not multi-user identity | Loopback default, same-origin/CSRF/session controls, legacy route scopes, rate limits |
| Remote/principal-authenticated | PAT/session identifies a distinct principal | Hashed/constant-time auth, disabled/revoked/expired checks, scopes, zones, CAS, idempotency, bounds |

Tailscale identity headers are display labels only. They never authorize; a token is always required.

## Shipped controls

Phases 1–4 provide transactional writes and `tasks.version` optimistic concurrency. Phase 3 adds principal kinds, PAT hashes, scopes, and zones; Phase 5 wires service-mode auth, secure sessions/CSRF, origins, rate limits, loopback defaults, and WAL. Phase 6 adds renewable leases and force release; Phase 7 replays identical `/api/v1` mutations by `Idempotency-Key`. Phases 8–10 add review records, seven completion-policy gates, application workflow validation, and a guarded rebuild with backup plus foreign-key verification. Phase 11 keeps external links generic; Phase 12 makes wired mutation + outbox insert atomic. Phases 13–15 provide scoped `/api/v1`, typed 409s, and a constrained MCP bridge. Phase 16 redacts known credential shapes at durable capture and egress.

## Honest residual risks

- Filesystem access is full local trust. `AIQA_ACTOR` and `AIQA_SESSION_ID` are advisory and spoofable.
- `require_human_approval` is a no-op as a human-identity control in local-trust mode: all local callers collapse onto the `human`-typed `local-operator`; it only becomes meaningful with remote agent principals.
- Implementer/reviewer distinctness rests on a spoofable actor label in local/service paths until distinct authenticated remote principals are threaded through every writer; the daemon can resolve HTTP event actors from `AIQA_ACTOR` rather than the authenticated principal.
- Legacy `/api/*` has no idempotency layer. Its browser writes do not send `tasks.version`, so concurrent browser writers remain last-write-wins.
- `aiqa next` does not consult `task_leases`; Markdown import can set `in_progress` without the lease gate. The transition gate is a backstop, not a universal reservation guarantee.
- The global lock is machine-wide, not per-resource; stale recovery may stall users for 60 seconds. The board UI cannot supply a lease token, so force-release is the local recovery path.
- Review state is limited by zero-commit/bare-repo/submodule cases and path-only hashing of already-untracked content. Epics bypass the independent-review block, and an unresolvable repo prevents it from evaluating.
- External links are not verified/refreshed; URLs/metadata printed by explicit queries can leak into captured logs, and Phase 11 does not backfill legacy fields.
- Outbox delivery is at-least-once: its one-hour claim lease has no owner, heartbeat, or fencing token. `review.requested` and generic `task.updated` events do not exist.
- WAL sidecar behavior on unusual network filesystems is not fully proven by pragma readback; `AIQA_SQLITE_JOURNAL=delete` is the escape hatch.
- Phase 16 does not backfill historical secret-bearing rows, inspect PNG contents, or cover every credential shape; MCP transcripts are outside AIQA's control. `allow_auto_merge` and `AIQA_SIGNING_KEY_FILE` remain deferred/unimplemented.
