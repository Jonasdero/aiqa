# AIQA Work Ledger: Multi-Agent Expansion Plan

Status: ARCHIVED DRAFT — historical pre-implementation architecture plan. No code changes were
made under the original plan; later phase sections record what shipped and may be superseded by
current operator truth in `README.md` and `docs/`.

## 1. Current State

AIQA today is a **single-tenant, local-trust** SQLite-backed CLI/server. Key existing pieces
this plan builds on or must replace:

- **Actor identity**: `resolveActor()` (`src/core/store.ts:103`) reads `AIQA_ACTOR` or
  `AIQA_SESSION_ID` from the environment as a free-text audit label. It is advisory only —
  anyone can set any value. There is no notion of a verified principal.
- **Claim/lease precedent**: `tasks.claimed_by`/`claimed_until` + `claimTask()`
  (`src/core/store.ts:400`) already implement a real optimistic compare-and-swap claim
  (`UPDATE ... WHERE claimed_until IS NULL OR claimed_until <= now`), with a 15-minute default
  TTL and no renewal/heartbeat API. This is the direct ancestor of `task_leases` and should be
  generalized, not replaced.
- **Locking**: `src/core/lock.ts` provides one global cross-process file lock
  (`withMutationLock`), used to make read-modify-write command bodies atomic. It is a coarse
  global mutex, not per-row — fine for today's single-process-at-a-time CLI usage, likely too
  coarse once multiple remote agents contend on unrelated tasks concurrently.
- **Schema evolution**: no migration framework exists. `src/core/db.ts`'s `SCHEMA` is rerun
  idempotently on every open; legacy columns are added via `ensureColumn()`
  (PRAGMA introspection + guarded `ALTER TABLE ADD COLUMN`). There is no `schema_migrations`
  ledger and no support for renames, backfills, or drops.
- **Policy model**: `task_policy.require_independent_reviewer` + `independentReviewProblems()`
  is a single-purpose, working precedent for a policy gate, enforced inside the one shared
  `doneProblems()` Definition-of-Done gate.
- **Security**: server is loopback-only with same-origin checks plus one shared bearer token
  (no principals, no scopes). The CLI has no auth at all — trust boundary is filesystem access
  to `~/.aiqa/`.
- **Markdown projection**: DB is authoritative; every task write regenerates a markdown file,
  tolerating projection failure as recoverable drift, git-audit-committed.
- **Not present today**: principals, scopes, per-request auth beyond one shared token, generic
  typed task links (only fixed `task_dependencies`/`task_related`), a `reviews` table (review
  evidence today is inferred from actor-diffing on `verification_runs`/`events`), an outbox,
  idempotency tracking, a versioned API, a remote CLI, an MCP server, and secret redaction.

## 2. Proposed Data Model

- **`principals`**: id, kind (`human`|`agent`|`service`), display_name, created_at, disabled_at.
- **`principal_tokens`**: id, principal_id, token_hash (never store raw), scopes (JSON array),
  created_at, expires_at, revoked_at. Hashed + constant-time compared, following the existing
  `constantTimeEqual` precedent in `src/server/security.ts`.
- **`task_leases`**: a renewable, explicit hold on a task -- id, seq, task_id, principal_id,
  lease_token_hash (never store raw), acquired_at, heartbeat_at, expires_at, released_at,
  version_at_claim. **Phase 6 amendment**: this table is ADDED ALONGSIDE
  `claimed_by`/`claimed_until` + `claimTask()`, not a generalization of them as originally
  written here -- the two mechanisms coexist as separate, parallel reservation systems in phase 6
  (`aiqa next`'s claim path is completely untouched). The actual generalization/cutover (removing
  `claimed_by`/`claimed_until`, migrating `next.ts` onto `task_leases`) is an explicit commitment
  deferred to Phase 14 (remote CLI), not done in phase 6. `task_leases` keeps the same
  CAS-on-expiry semantics as `claimTask()` but adds explicit heartbeat/release/abandon and an
  admin force-release override.
  - **FIX F1**: `lease:claim` (the scope gating `task_leases` acquisition) is the SAME scope
    `next.ts`'s claim path already uses (`requireScope(ctx, "lease:claim")`) -- a deliberate
    widening, not a new dedicated scope. Any token already minted with `lease:claim` for `next`
    gains `task_leases` acquisition authority too, and vice versa.
  - **FIX F2**: cross-principal lease-transfer prevention (`assertLeaseOwner`'s ownership check)
    is real only once distinct remote principals exist (Phase 14). Today every local caller
    (CLI, local-mode HTTP via `localHumanContext()`, which always resolves `principalId: null`)
    collapses onto one shared `local-operator` principal, so within that identity, raw lease-token
    possession alone transfers ownership.
- **`idempotency_records`**: key (client-supplied), principal_id, request_hash, response_json,
  created_at, expires_at — for safe retry of remote-CLI/MCP writes.
- **`reviews`**: id, task_id, reviewer_principal_id, reviewer_actor, reviewed_commit,
  reviewed_diff_hash, verdict, findings, created_at — promotes the current actor-diffing
  independent-review inference into a real, queryable record; the existing
  `independentReviewProblems()` check becomes `reviewProblems()` (Phase 8, shipped): "does a
  CURRENT `reviews` row exist with a reviewer distinct from the implementer" instead of inferring
  from `verification_runs.actor`. **Correction (Phase 8 amendment below)**: no `attempt_id`
  column (dropped from an earlier draft of this schema, see the migration's own FIX M1-style
  comment); field is `findings`, not `notes`.
- **`task_policy`** (generalized in Phase 9, shipped): task_id (PK), plus one `TEXT 'true'|'false'`
  column per completion-policy flag — `require_fresh_verification`, `require_independent_reviewer`
  (pre-existing, Phase 8), `enforce_scope`, `enforce_repo_binding`, `require_clean_worktree`,
  `require_verification_success`, `require_human_approval` — created_at, updated_at. Seven flags,
  no eighth: `allow_auto_merge` is deliberately DEFERRED until a real consumer exists (it is then
  one more `ensureColumn()` call, no migration file). The six new columns were added via
  `ensureColumn()` ALTERs, not a new migration file, since the table already existed. Two distinct
  default sets, kept identical by test (`T-M4`): **`LEGACY_POLICY`** (all-false — what a pre-Phase-9
  row's schema defaults produce, AND what the ABSENCE of a row resolves to) versus
  **`defaultPolicyForRisk(risk)`** (the cumulative risk-tier table applied at creation time). The
  `TEXT 'true'/'false'` encoding matches the pre-existing column and `tasks.regression_required` —
  deliberately not a second boolean encoding.
- **`task_links`** (Phase 11, shipped): generic external-reference table (`task_id`, `system`,
  `relation`, `external_id`, optional `url`, JSON-text `metadata`, `created_at`). It lives alongside
  the unchanged legacy `tasks.github_issue`/`linear_id`/`pr` fields and does not subsume
  `task_dependencies`/`task_related`; see the Phase 11 amendment below.
- **`outbox`**: id, seq, event_type, aggregate_type, aggregate_id, metadata-only `payload`, unique
  `idempotency_key`, attempts, available_at, published_at, bounded last_error, and created_at — a
  transactional outbox for at-least-once delivery to a future consumer.
- **`schema_migrations`**: id, applied_at, checksum — ledger of applied migrations, replacing
  "infer version from column presence" with an explicit version. The existing `ensureColumn()`
  helper's ALTER-TABLE-if-missing logic is retained as the *executor* underneath each migration
  step (safe to keep re-running), but each step is now numbered and recorded.
- **`tasks.version`**: integer, incremented on every update, used for optimistic-concurrency
  writes from remote/multi-agent callers (`UPDATE tasks SET ... WHERE id=? AND version=?`),
  mirroring the existing `claimTask` CAS pattern rather than inventing a new one.

## 3. Security Model

- **RequestContext**: every mutating call (CLI, server, remote CLI, MCP) resolves to a
  `RequestContext { principalId, actor, principalType, scopes, zones }`. Local CLI direct-DB
  access remains a distinct trust zone ("local operator") from remote/networked callers.
- **Scopes**: coarse-grained, checked at the command-dispatch layer, not scattered through
  `store.ts`. The real, exhaustive vocabulary (`src/core/context.ts`'s `SCOPES` constant) is:
  `task:read`, `task:create`, `task:update`, `task:transition`, `task:delete`, `lease:claim`,
  `lease:heartbeat`, `evidence:write`, `verification:write`, `review:submit`, `project:read`,
  `project:write`, `admin:principals`, `admin:tokens`, `admin:policies`.
- **Trust zones** (Phase 3 calls this the **caller trust zone**, to distinguish it from the new
  "task placement zone" concept below — the two are never the same thing): (1) local CLI/direct
  DB — implicitly trusted, unchanged; (2) local server — today's shared-token model, kept for the
  existing web UI; (3) remote/principal-authenticated — new, requires `principal_tokens` and
  per-request scope checks.
- **Task placement zone** (new in Phase 3, distinct from the caller trust zone above): a
  free-text label on a task (`tasks.zone`, default `'local'`) gated by a token's `zones`
  allow-list (`principal_tokens.zones`, or the wildcard `*` for "all zones"). Phase 3 ships the
  column and the token field but does not yet enforce it broadly — only `src/commands/next.ts`'s
  claim path checks it (`zoneAllowed`/`requireZone`, `src/core/context.ts`).
- **Fail-closed**: any request that cannot resolve to a principal + sufficient scope in trust
  zone (3) is rejected; zone (1)/(2) behavior is preserved unchanged for backward compatibility.
  An empty `zones` array on a `RequestContext` likewise denies every task placement zone,
  including the wildcard, rather than defaulting to "allow everything."
- **Phase 5 amendment (service mode HTTP wiring)**: `authenticateToken()` (`src/core/principals.ts`)
  is now wired directly into HTTP via `src/server/security.ts`'s `authenticateRequest()`, accepting
  an `Authorization: Bearer` PAT in service mode. Trust zone (2) ("today's shared-token model") is
  now explicit and **local-mode-only** — service mode never accepts a shared-token-shaped credential
  at all, even if presented (there is no fallback/dual-accept path). Tailscale identity headers
  (`Tailscale-User-Login` etc.) are read only as an operator-facing *label*, never as an
  authorization input — they never grant a scope, principal, or session on their own. Trusting them
  even as a label additionally requires a two-condition gate: `AIQA_TRUST_TAILSCALE_HEADERS=1` AND
  the immediate peer address being in `trustedProxyIps` (`AIQA_TRUSTED_PROXY_IPS`, defaulting to
  loopback) — either condition alone is insufficient, closing the header-spoofing gap a
  single-condition check would leave open to any non-proxied direct caller.

## 4. API Design

- New versioned surface `/api/v1/*`, additive alongside the existing unversioned `/api/*`
  (which keeps serving the current web UI unchanged — see compat strategy).
  `/api/v1` routes carry `RequestContext`, require scoped `principal_tokens`, and return
  responses shaped for remote/MCP consumption (stable, documented, versioned error codes).
- Route dispatch keeps the existing single-ordered-table pattern (`API_ROUTES` in
  `src/server/server.ts` / `src/server/api.ts`) — a new `API_V1_ROUTES` table parallel to it,
  not a rewrite of the dispatch mechanism.
- **Phase 5 amendment**: `API_V1_ROUTES`' first cut landed this phase — exactly 3 routes:
  `GET /api/v1/whoami` (no scope beyond authentication), `GET /api/v1/tasks/:id`
  (`task:read`), and `POST /api/v1/tasks/:id/move` (`task:transition`, with an optional
  `expectedVersion` field enabling CAS via the existing `tasks.version`/`VersionConflictError`
  mechanism from phase 4). Every route declares its own `requiredScope`, checked by the
  dispatcher via `requireScope()` before the handler runs — the full versioned surface (admin
  routes, more resources) remains Phase 13.

## 5. Migration Ordering

This plan is sequenced as 17 phases (Section 9), each a single commit/PR slice, ordered so that
every phase only depends on capabilities landed in an earlier phase:

- **Principals before leases, idempotency, reviews, and everything auth-shaped**: `task_leases`,
  `idempotency_records`, and `reviews` all carry a `principal_id` foreign key. Principals/auth
  (phase 3) must exist before any of those tables are meaningful, so it lands right after the
  migration framework (phase 2) that both it and every later schema change depend on.
- **Task versions before service mode**: `tasks.version` optimistic-concurrency (phase 4) is a
  hard prerequisite for service mode (phase 5). Service mode is what turns AIQA from a
  single-process-at-a-time CLI into a daemon that can accept concurrent remote writers; doing
  that before optimistic-concurrency exists on `tasks` would let two concurrent writers race a
  read-modify-write with no CAS protection at the row level (the global `withMutationLock`,
  Section 8 risk 1, is a cross-process file lock — proven by
  `test/core/mutation.concurrency.test.ts` spawning real separate `bun run src/cli.ts`
  processes — but it only protects callers that actually acquire it, and it is scoped to this
  single-process-at-a-time CLI/local-server model, not to a future daemon that admits concurrent
  remote writers it can't serialize the same way). Service mode is therefore explicitly gated on
  phase 4 landing first, and must not enable concurrent remote writers until `tasks.version`
  exists and is enforced.
- **Reviews before policy gates**: the `reviews` table (phase 8) must exist before "policy
  gates" (phase 9) generalizes `task_policy` — the generalized policy gate framework is written
  to consume `reviews` rows directly (real reviewer-distinct-from-implementer records) rather
  than adding a second policy mechanism that still infers from actor-diffing.
  **Phase 8 amendment (correction)**: the sentence that used to read here ("`require_independent_
  reviewer` is migrated onto `reviews` as part of phase 9, not before") was wrong about the phase
  boundary and is corrected as of Phase 8 (shipped): the ENFORCEMENT MECHANISM moves onto `reviews`
  in **Phase 8** — `doneProblems()` calls `reviewProblems()`, which reads real `reviews` rows (via
  `currentValidReview()`), not actor-diffing — via the existing, unchanged `setIndependentReviewPolicy()`/
  `task_policy.require_independent_reviewer` flag (now wrapped by `aiqa policy set <id>
  --require-independent-reviewer[=true|false]`, no new store function, no schema change). Phase 9
  generalizes the POLICY *SHAPE* (risk tiers, more flags, more policy dimensions than this one
  boolean) — it does not introduce real review rows; those already exist as of this phase.
  **Phase 9 amendment (shipped)**: the risk-tier defaults apply ONLY to non-human-created tasks.
  `createTask()` takes an optional trailing `ctx`; a human-typed (or absent) principal resolves to
  `LEGACY_POLICY` and writes NO `task_policy` row at all, so `aiqa new` is byte-for-byte unchanged.
  Only an agent/service-typed creating principal gets `defaultPolicyForRisk(risk)`. That branch has
  no reachable production caller in Phase 9 (local CLI is human; legacy `/api/tasks` is shared-token
  with no principal; `/api/v1` task creation is Phase 13) — it ships unit-tested-only ahead of its
  consumer, the same deliberate posture as Phase 6's leases-alongside-`claimTask()`.
  Also amended here: the brief for this phase called the CI-shaped flag `require_ci_success`; the
  SHIPPED name is **`require_verification_success`**. It is bound to this repo's own
  `verification_runs` evidence (a green, non-stale row at the current HEAD) and reads **no external
  CI system whatsoever** — no GitHub Actions, no anything. A column named `ci_success` that never
  consults CI would be fake enforcement, and renaming was free before ship and a migration dance
  after. The brief-name → actual-name mapping is recorded here so the spec lineage stays traceable.
- **Redaction initially shipped late, then closed in Phase 16**: redaction was deliberately
  deferred until after the versioned API (13), remote CLI (14), and MCP (15). Phase 16 now provides
  the central payload-shape-aware redactor in `src/core/redact.ts`, re-audits the Phase 6–15
  durable and remote-facing seams, and makes service mode's `redactForLog()` delegate to that
  module instead of keeping a parallel log-only implementation.
- **`task_links` is additive-only, not a migration of existing tables**: `task_dependencies`
  and `task_related` are not touched, deprecated, or backfilled into `task_links` in this pass
  (phase 11). `task_links` exists for new relationship kinds only; see Section 6 for the
  compatibility boundary.
- **Outbox before its first consumer**: outbox (phase 12) intentionally lands before any real
  consumer exists (remote CLI/MCP are phases 14–15) — see Section 8 risk 5 for the validation
  approach used to de-risk this ordering.

## 6. Backwards-Compatibility Strategy

- Existing unversioned `/api/*`, the CLI, and the markdown projection format are **not**
  changed by this plan — `/api/v1` is additive, existing web UI and CLI commands keep working
  unmodified throughout all phases.
- `task_dependencies`/`task_related` are kept as-is; `task_links` is additive, not a
  replacement, in this pass.
- `ensureColumn()`-style idempotent column addition is preserved as the underlying mechanism for
  each migration step; `schema_migrations` adds ordering/tracking on top, it does not replace
  the safety mechanism.
- **The ABSENCE of a `task_policy` row IS the documented legacy policy (Phase 9, shipped)** — so
  Phase 9 ships **no backfill migration, deliberately**. `resolveTaskPolicy()` resolves "no row" to
  `LEGACY_POLICY` (all seven flags false = today's exact lenient behavior, every gate a stderr
  warning), which means every pre-Phase-9 task is already lenient without a byte being written, as
  is every task created by a path that writes no policy row (`migrateFromMarkdown`,
  `importFromMarkdown`) — semantically right, since an imported legacy task IS a legacy task. This
  also avoids adding a write to `openConnection()` (currently idempotent DDL only) and avoids a
  cross-process `INSERT..SELECT` race on `task_policy`'s primary key.
- The existing shared-token server auth model is preserved for the existing web UI trust zone;
  principal-based auth is additive for the new remote/MCP trust zone.

## 7. Test Strategy

- Every new table gets the same test-file-per-concern pattern already used.
- Concurrency: extend `test/core/mutation.concurrency.test.ts`'s existing pattern to cover
  `task_leases` CAS races and `tasks.version` optimistic-concurrency conflicts.
- Migration ledger: a test that boots against a pre-migration fixture DB and asserts the full
  migration chain applies idempotently (rerun twice, same end state).
- Security: extend `test/server/security.test.ts` for principal/scope-based auth on `/api/v1`,
  keeping existing shared-token tests unchanged for `/api/*`.
- Idempotency: replay-the-same-request tests proving `idempotency_records` returns the cached
  response rather than re-executing a write.

## 8. Concrete Risks

1. **Global mutation lock as an accepted, deliberate scope limit**: `withMutationLock`
   serializes ALL read-modify-write commands machine-wide (it is a cross-process file lock at `~/.aiqa/.aiqa-mutation.lock`, not scoped to one process). This plan explicitly keeps the
   existing global lock (`src/core/lock.ts`), as-is, for all 17 phases rather than moving to
   per-resource locking now — this is an accepted, deliberate scope limit for now, not an
   oversight: the added value of per-resource locking is not worth the complexity until
   concurrency tests demonstrate real contention. It is revisited only if concurrency tests
   later show real contention or starvation once service mode (phase 5) and remote writers
   (phases 13–15) are in use.
2. **No principals/auth today**: introducing principals is new trust-model surface area
   touching every write path — the top schedule risk.
3. **Migration-framework introduction is a genuine pattern break**, not an extension — every
   existing `ensureColumn()` call site needs to be reconciled against the new
   `schema_migrations` ledger without breaking already-deployed local `~/.aiqa/` databases.
4. **`task_links` vs. existing `task_dependencies`/`task_related`**: resolved in Phase 11 — the
   existing tables remain authoritative for internal dependency-cycle/related semantics;
   `task_links` stores external references only.
5. **Outbox without a consumer**: building `outbox` before remote CLI/MCP exist means it ships
   with no real consumer to validate against — consider a lightweight debug consumer as
   validation before the outbox phase is considered done.
6. **Redaction retrofit risk (closed in Phase 16)**: because redaction landed after phases 13–15,
   Phase 16 re-audits leases, idempotency records, reviews, outbox payloads, API mapper output,
   remote CLI output, and MCP result envelopes for secret-shaped fields.
7. **Accepted B1 risk (service-mode UI over the legacy /api/* surface)**: service mode's
   session-authenticated web UI reaches the legacy, unversioned `/api/*` surface (`server.ts`'s
   `GET /` handler, once a session exists). That surface now enforces per-route scope checks
   (mirroring `/api/v1`'s `requireScope()` pattern), but it still has no `tasks.version` CAS on
   its write routes. Two remote browser tabs, both signed in with sufficient scope, can silently
   last-write-wins clobber each other's edits there — the same race `tasks.version` exists to
   prevent -- not because the legacy route lacks CAS support (`postMove`, src/server/api.ts, DOES already honor a `body.expectedVersion` field through to `updateTask()`'s CAS check), but because the board UI's client-side JS never sends one. The scope gap was
   closed on this branch; the remaining CAS gap is still a deliberate, user-approved scope
   decision, not an oversight. Revisit when the legacy surface either gets CAS retrofitted, or is
   superseded entirely by Phase 13's `/api/v1`.
8. **WAL is a persistent database-FILE property, not a mode-scoped one**: enabling
   `PRAGMA journal_mode=WAL` (Phase 5, `src/core/db.ts`) affects every subsequent `getDb()` open
   against the same database file, including plain single-process CLI opens — not just
   daemon/service-mode opens. The pragma-readback check (`db.query("PRAGMA journal_mode = WAL").get()`)
   confirms SQLite itself reports `"wal"`, but this is NOT a full corruption guard: on some
   network filesystems, `-shm` sidecar creation can partially succeed in a way that isn't fully
   verifiable from a successful pragma readback alone. `AIQA_SQLITE_JOURNAL=delete` is the
   documented escape hatch for an operator on such a filesystem, read before the automatic
   WAL-conversion attempt on their next `getDb()` open.
9. **The local-mode `/api/v1` admin-scope carve-out (FIX B6) must be preserved as Phase 13 adds
   more admin routes**: local shared-token auth resolves to `localHumanContext()`, which grants
   the full `SCOPES` set including every `admin:*` scope, since it's meant to authorize the
   loopback-only board UI. `deniesAdminViaSharedToken()` (`src/server/api-v1.ts`) is the one
   enforcement point closing that gap for `/api/v1`. No route shipped in this phase actually
   declares an `admin:*` `requiredScope` yet, so this invariant today has only unit-level test
   coverage (`test/server/api-v1.test.ts`) — it must not silently rot as Phase 13 adds real
   admin routes that would otherwise be reachable via local shared-token auth.
10. **`aiqa next` does not consult `task_leases` (Phase 6)**: `next.ts`'s claim path is completely
    untouched by phase 6 and never checks for an active lease -- it can still hand out a task that
    already has an active `task_leases` hold, as long as that task hasn't moved to `in_progress`
    yet. The move-into-`in_progress` gate (`leaseTransitionProblems`, `src/core/leases.ts`) is the
    fail-closed BACKSTOP at the actual status transition, not a guarantee that `next` and leases
    never overlap.
11. **`importFromMarkdown` is a second, real lease bypass (Phase 6)**: a hand-edited task
    projection can set `status: in_progress` via `aiqa import markdown` with NO lease check at all
    -- the in_progress gate above is `runMove`-only. This is a real bypass beyond "the caller
    simply never takes a lease," documented here rather than silently left as an assumed guarantee.
12. **The 60-second lock-recovery stall is unchanged by Phase 6, but now guards lease writes too**:
    `withFileLock`'s `LOCK_STALE_MS` (`src/core/lock.ts`) means a process that crashes while
    holding the workspace mutation lock mid-lease-operation (claim/heartbeat/release/abandon/
    force-release) can stall every other `withMutationLock` caller for up to 60s before the
    stale-holder-liveness check reclaims it. Not something this phase changes -- worth naming
    because lease operations are a new class of caller that can now hit this window.
13. **The board UI's legacy move route has no lease-token affordance (Phase 6)**: `postMove`
    (`src/server/ui/api.ts`, around line 178) posts task moves as `{ status }` only -- there is no
    `leaseToken` field anywhere in that file, and no other function there supplies one to the move
    endpoint. Now that the lease gate correctly applies to the legacy `/api/*` move route (this
    phase's earlier M8 fix), any task with an active lease becomes undraggable into/out of
    `in_progress` on the board UI -- it surfaces as a generic 400 with no operator guidance. This is
    a correct, intentional consequence of the design, not a bug. The operator's recovery path today:
    `aiqa lease force-release <id> --reason "..."`, wait for the lease to expire, or have the lease
    holder move it via CLI with their token. This may warrant a UI affordance in a later phase, but
    is out of scope for Phase 6.
14. **Service-mode actor-source gap in self-review prevention (Phase 8)**: `submitReview()`'s
    self-review check (`src/core/reviews.ts`) compares `resolvedImplementerActor()` against the
    submitting reviewer's `resolveActor(ctx)`. This is meaningful for CLI-driven work, where the
    actor comes from `AIQA_ACTOR`/`AIQA_SESSION_ID` set by whoever is actually running the
    command. In service mode, `updateTask()` has no `ctx` parameter, so `events.actor` for
    HTTP-driven moves falls through to `resolveActor()`'s env branch on the DAEMON PROCESS, not
    the authenticated principal's name — meaning `implementationActor()`/
    `resolvedImplementerActor()` reflects the daemon's env label, not the real remote actor, for
    any task moved via HTTP. This check is therefore NOT a meaningful separation-of-duties control
    for HTTP/service-mode-driven work: it either fails closed (blocks every reviewer) if the
    daemon has no `AIQA_ACTOR` set, or silently always passes (never blocks anyone) if it does.
    Named, accepted gap for this phase — fixing it requires threading `RequestContext` through
    `updateTask()`/attempt-recording, out of scope here.
15. **The epic carve-out for the policy-independent review block (Phase 8)**: `doneProblems()`
    returns early for `role==="epic"` BEFORE `reviewProblems()` is ever called, so the
    policy-independent "a still-valid `changes_requested`/`rejected` review always blocks done"
    rule (STEP A in `reviewProblems()`) does NOT apply to epics — matching the lease gate's
    (`activeLeaseProblems`) identical epic carve-out. Stated explicitly here as a deliberate
    design choice, not an oversight.
16. **Zero-commit / bare-repo / submodule limitations of `currentReviewedState()` (Phase 8)**:
    `git rev-parse HEAD` failing for any reason (no commits yet, a bare repo, or any other
    resolution failure) is treated uniformly as "cannot resolve state" (null) — this is not
    further distinguished into separate cases, matching `runGitAt`'s existing error shape.
    Untracked files are hashed by PATH LIST ONLY, not content (by design, user-confirmed): a new
    untracked file invalidates a review, but editing an already-untracked file's content between
    two checks does not change the hash. A change inside a submodule (its checked-out commit, or
    dirty state within it) does not appear in the parent repo's `git diff`/`ls-files` output used
    here, so it does not invalidate a review of the parent repo. The resulting
    `reviewed_diff_hash` is also only meaningfully comparable within one machine/git installation
    (matching the existing service-mode caveat that the daemon needs the task's repo on its own
    filesystem) — different git versions/configs can format `git diff` differently even for
    byte-identical trees, despite the hardened flags (`--no-color --no-ext-diff --no-textconv
    --no-renames --binary -c core.abbrev=40`) narrowing this.
17. **The policy-independent review block is itself conditional on repo resolvability (Phase 8,
    FIX F18)**: `reviewProblems()`'s STEP A ("a still-valid non-approved verdict always blocks
    done, regardless of policy") can only run if `currentReviewedState()` can resolve the task's
    repo — if it can't, there is no state to compare a stored review against, so STEP A silently
    cannot fire either (folded into the same "policy off + unresolvable repo -> no problems"
    early return `reviewProblems()` uses for STEP B). "Blocks regardless of policy flag" is
    itself conditional on repo resolvability; this is documented explicitly rather than left
    implicit.
18. **`require_human_approval` is a NO-OP in local-trust mode (Phase 9)**: this is risk 14's sibling
    and is called out just as loudly. The gate requires a currently-valid `approved` review whose
    `reviewer_principal_id` joins to a `principals` row with `type='human'`. But
    `ensureLocalOperatorPrincipal()` (`src/core/principals.ts`) inserts the shared `local-operator`
    principal with `type='human'`, and every local caller (the CLI, and local-mode HTTP via
    `localHumanContext()`) collapses onto it. So in local-trust mode EVERY review is human-typed —
    **including a review submitted by an agent driving the CLI**. Turning this flag on locally
    therefore only enforces "a current approval exists", not "a human approved it". It becomes a real
    separation-of-duties control only in service mode, where an agent authenticates with an
    agent-typed principal token. Tested both ways (`test/commands/done.policy-gates.test.ts` mints a
    real agent-typed principal to prove the agent path blocks).
    Related, same phase: **`allow_auto_merge` is deferred, not forgotten** — per the user decision it
    is cut from Phase 9 entirely (no column, no `TaskPolicy` field, no CLI flag, no tests) until a
    real consumer exists, at which point it is one more `ensureColumn()` call.

## 9. Planned Commit/PR Slices (17 total)

1. **docs plan** — this document.
2. **migrations** — `schema_migrations` ledger + runner, built on top of the existing
   `ensureColumn()` executor.
3. **principals/auth** — `principals`, `principal_tokens`, `RequestContext`, scope checks.
4. **task versions** — `tasks.version` column + optimistic-concurrency writes
   (`UPDATE ... WHERE id=? AND version=?`). The version bump happens on every `tasks`-row write;
   CAS-conflict-detection (`VersionConflictError`, HTTP 409) is enforced specifically at
   `updateTask()` — and therefore at every command and HTTP write handler that funnels through it
   — with `claimTask()` deliberately excluded (its `claimed_by`/`claimed_until` fields move to a
   dedicated leases table in a later phase) and the other single-column bump-only sites
   (`deleteTaskRows`, `reorderTasks`, `setParent`, the `createRegression` status-promote path, and
   the markdown import/migrate paths) truthfully bumping `version` but not CAS-checked.
5. **service mode** — shipped across two commits: (a) the service-mode core (`src/server/
   service-mode.ts` config resolver, signed session cookies + CSRF in `session.ts`, rate limiting
   in `ratelimit.ts`, `Authorization: Bearer` PAT auth wired into `authenticateRequest()` in
   `security.ts`) — only lands after phase 4, since it is what first allows concurrent remote
   writers against `tasks`; and (b) this phase's closing slice: the `API_V1_ROUTES` first cut
   (Section 4) plus real WAL pragmas (Section 2/8) so those concurrent remote writers don't
   contend against a rollback-journal-mode database. The `?token=` query-param auth path was
   removed as an intentional breaking-but-unused change earlier on this branch (no shipped caller
   ever used it) rather than carried forward into the bearer/session model. The accepted B1 risk
   (legacy `/api/*` reachable, unversioned, over the session-authenticated UI — Section 8 risk 7)
   now covers only the remaining `tasks.version` CAS gap on that surface, not scope checks — this
   branch retrofitted real per-route scope enforcement onto every legacy route; the CAS gap is
   still a deliberate, user-approved scope decision, not an oversight.
6. **leases** — `task_leases`, ADDED ALONGSIDE `claimed_by`/`claimed_until` and `claimTask()`
   (see Section 2's Phase 6 amendment) -- `next.ts`/`claimTask()` are completely untouched by this
   phase; the actual generalization/cutover is deferred to Phase 14.
7. **idempotency** -- `idempotency_records`. Shipped (see the "Phase 7: idempotent HTTP
   mutation handling" section below for what was actually built, including the honest
   TTL/safety properties and the new risks it introduces).

8. **reviews** (shipped) — `reviews` table, wired into the DoD gate via `reviewProblems()`
   (replacing `independentReviewProblems()`). `aiqa review submit`/`list`, `aiqa policy set`
   (wrapping the existing `setIndependentReviewPolicy()`), `POST`/`GET /api/v1/tasks/:id/reviews`.
   See Section 8 risks 14–17 for this phase's named gaps/limitations.
9. **policy gates** (shipped) — `task_policy` generalized from one flag to SEVEN via six
   `ensureColumn()` ALTERs (no new migration file); `src/core/policy.ts` (`TaskPolicy`,
   `LEGACY_POLICY`, `defaultPolicyForRisk`, `resolveTaskPolicy`); `policyGateProblems()` folded into
   `doneProblems()` — the ONE shared DoD gate, so `aiqa done` and `importFromMarkdown` can never
   diverge; risk-tier defaults at creation for non-human principals; `aiqa policy set` extended to
   all seven flags with PARTIAL OVERLAY semantics plus a new `aiqa policy show [--json]`. See
   Section 10 below for what shipped in detail, and Section 8 risk 18 for the named limitation.
   **Phase 13 commitments recorded here:**
   - `GET`/`PATCH /api/v1/tasks/:id/policy` is deferred to Phase 13, NOT shipped in Phase 9. These
     would be the FIRST routes declaring an `admin:*` `requiredScope`, and Section 8 risk 9 says that
     must not ship without integration coverage of the local-mode admin carve-out
     (`deniesAdminViaSharedToken()`) — which is Phase 13's work.
   - Phase 13 threads `ctx` into HTTP task creation, activating the agent/service tier-defaults
     branch with no further policy changes.
   - **`enforce_repo_binding` effectively forbids HTTP/daemon-driven `done`**: the gate resolves the
     CALLER's cwd, and a daemon's cwd will never match a task's own checkout, so a repo-bound task
     with this flag on can only be completed via the CLI, from that checkout. That is **intended for
     now — Phase 13 to revisit** (options then: an explicit client-supplied repo context, or a
     documented service-mode carve-out). Stated explicitly rather than discovered later.
   - **Open question: the tier defaults key on the CREATING principal, which conflates author with
     implementer.** The common flow — a human files a task, an agent picks it up via `aiqa next` —
     yields `LEGACY_POLICY` and the task never receives safe defaults at all. This is the user's
     confirmed Phase 9 decision, recorded here as a known gap rather than silently accepted. Candidate
     fix for Phase 13+: apply (or tighten) the risk-tier defaults when an agent-typed principal takes
     the LEASE, not only at creation.
10. **kinds/workflows/zones** — principal kinds, workflow definitions, trust zones. Adds the
    validated task-placement-zone *vocabulary* (allowed zone slugs) constraining the
    already-existing `tasks.zone`/`principal_tokens.zones` columns from Phase 3 — it does not
    introduce a new column.
11. **task links** — generic `task_links`, additive only (Section 6).
12. **outbox** — `outbox` table + delivery mechanism, plus a lightweight debug consumer for
    validation (Section 8 risk 5).
13. **versioned API** — `/api/v1/*` surface.
14. **remote CLI** — networked CLI client against `/api/v1`.
15. **MCP** — MCP server surface.
16. **redaction** — secret redaction middleware; re-audit phases 6–15 payloads (Section 8
      risk 6). Historical commitment, now closed: verification-command output previously crossed the
      wire without redaction; Phase 16 routes it through the central secret redactor before transmission and
      persistence, and Phase 14 does not add a second partial redactor.
17. **deployment docs** — operational runbook.

## 10. Phase 7: Idempotent HTTP Mutation Handling (shipped)

`idempotency_records` (migration `004_idempotency.sql`) plus `src/core/idempotency.ts` (DB
primitives) and `src/server/idempotency.ts` (HTTP-facing hashing/mapping) let a client safely
retry a `/api/v1` mutating route without double-executing it, keyed on a client-supplied
`Idempotency-Key` header + a hash of the request. Every `/api/v1` route now declares an explicit
`idempotency: "required" | "optional" | "off"` in `V1RouteDef` (`src/server/api-v1.ts`) — no
implicit default. `POST /api/v1/tasks/:id/claim` is `"required"` (the flagship use case: a lost
response to a claim must never silently re-claim and mint a second, different lease token);
`move`/`release`/`abandon`/`force-release` are `"optional"`; `heartbeat` and both `GET` routes are
`"off"`.

**TTL honesty**: do NOT read this as "a cached claim response can't outlive its lease token's max
lifetime" — `MAX_LEASE_EXTENSION_MS` is 24h but the DEFAULT lease TTL (`AIQA_LEASE_TTL_MS`) is only
15 minutes, so a cached claim replay routinely outlives the lease it describes by roughly 23h45m
in the common case (idempotency records default to a 24h TTL, `AIQA_IDEMPOTENCY_TTL_MS`). The
actual safety property: a replay returns the ORIGINAL response verbatim; the replayed body's
`expiresAt` field is the authoritative signal for whether that lease is still live; a client that
naively acts on a stale replayed token fails closed at its very next heartbeat attempt
(`heartbeatLease` re-validates against the live `task_leases` row, not the cached copy, and throws
`LeaseInvalidError("lease_expired", ...)` -> HTTP 409).

**New local-mode risk**: since all local callers collapse onto the single `local-operator`
principal (Phase 6 precedent, `resolvePrincipalId()` in `src/core/principals.ts`), two different
local processes that happen to pick the SAME idempotency key for the same operation will replay
EACH OTHER's cached response — including a raw lease token from a claim. Idempotency keys MUST be
per-operation random values (e.g. `crypto.randomUUID()`), never something a caller might
predictably reuse (a fixed string, a task id, a timestamp truncated to the second). This
requirement is now also documented in the project README, near the lease/API docs.

### Section 8 risk additions (Phase 7)

- **R2 (the honest crash-then-poisoned-retry-then-recovery path)**: a caller crashes mid-claim
  after its `beginIdempotent` INSERT lands but before `completeIdempotent` runs. A retry with the
  same key takes over the now-stale pending row (`pendingStaleMs()` window elapsed) and
  re-executes — but if the original mutation actually committed (a real lease now exists), the
  retry's own `claimTaskLease()` call throws `LeaseHeldError`, mapped to an UNCACHED 409 (FIX-5:
  409 is never completed, always discarded). This means a THIRD retry can succeed once the lease
  naturally expires or an operator runs `aiqa lease force-release`. This is honestly
  slightly-annoying-but-safe — not "it just works": the caller sees a spurious 409 on the retry
  that follows a genuine crash, and must retry again (or wait out the lease) to actually recover.
  No response is ever corrupted or double-applied; the cost is an extra round trip, not silent
  data loss.
- **R3/R7 (pending-stale window has no liveness proof)**: unlike `lock.ts`'s `withFileLock`
  staleness check (which confirms via `process.kill(pid, 0)` that a lock's holder process is
  actually dead before reclaiming), `pendingStaleMs()` has no analogous proof available — the
  "holder" of a pending idempotency row is an in-flight HTTP request handler, not a process with a
  discoverable pid recorded in the table. The window (default 5 minutes) is deliberately tuned
  well above worst-case handler duration (mutation lock wait + SQLite write + git `autoCommit`),
  not copied from `lock.ts`'s `LOCK_STALE_MS` — see the code comment on `pendingStaleMs()`
  (`src/core/idempotency.ts`) for why inheriting that number would be a false safety claim.
- **R9 (legacy `/api/*` has NO idempotency layer at all)**: this is a distinct gap from B1 (Section
  8 risk 7, which is about missing CAS/`expectedVersion` enforcement on legacy write routes) — the
  legacy, unversioned `/api/*` surface has no `Idempotency-Key` handling whatsoever, on any route,
  in any mode. A retried legacy write (e.g. the board UI double-submitting a move on a flaky
  connection) can double-execute exactly as it always could before this phase. Idempotent mutation
  handling in this phase is `/api/v1`-only, by design (Section 4's "additive, not a rewrite"
  precedent) — not retrofitted onto the legacy surface.

## 11. Phase 9: Risk-Based Completion Policy Gates (shipped)

`task_policy` grows from the single Phase 8 flag to **seven**, added with six `ensureColumn()`
ALTERs in `ensureColumns()` (`src/core/db.ts`) rather than a new migration file — the table already
existed (`migrations/001_initial.sql`), and migrations 001–005 are checksum-frozen. Same precedent
as `tasks.zone` (Phase 3) and `tasks.version` (Phase 4). `src/core/policy.ts` owns the mechanism
(`TaskPolicy`, `POLICY_COLUMNS`, `LEGACY_POLICY`, `defaultPolicyForRisk`, `resolveTaskPolicy`,
`policyDisableHint`); the gate logic lives in `src/core/store.ts` beside `reviewProblems()` and
`activeLeaseProblems()`, the same split `leases.ts`/`reviews.ts` already use.

### Cumulative risk-tier defaults (`defaultPolicyForRisk`)

| flag | low | medium | high | regulated |
|---|---|---|---|---|
| `require_fresh_verification` | ✅ | ✅ | ✅ | ✅ |
| `require_independent_reviewer` | ❌ | ✅ | ✅ | ✅ |
| `enforce_scope` | ❌ | ✅ | ✅ | ✅ |
| `enforce_repo_binding` | ❌ | ✅ | ✅ | ✅ |
| `require_clean_worktree` | ❌ | ❌ | ✅ | ✅ |
| `require_verification_success` | ❌ | ❌ | ✅ | ✅ |
| `require_human_approval` | ❌ | ❌ | ❌ | ✅ |

Keyed through `coerceRisk()` so an unknown/garbage risk string lands on **medium**, never on the
most lenient tier — a corrupted risk field must not be a silent policy downgrade.

### What each flag blocks on (and what `false` still does)

Every gate is skipped entirely for `role='epic'` (`doneProblems()` returns early for epics before
reaching them) — the same stated carve-out the review gate (FIX F14) and the lease gate already have.

- **`require_fresh_verification`** — blocks iff at least one `verification_runs` row exists AND the
  **NEWEST** one is stale. **Not** "any stale run": `verification_runs` is append-only and
  `isVerificationRunStale()` flags any row whose `commit_hash` isn't current HEAD, so the normal
  verify → commit → re-verify workflow permanently leaves older rows stale. An "any stale run
  blocks" rule would make every task whose runs span two or more commits **permanently
  uncompletable**, uncurable by re-running `aiqa verify` — and since `low` enables only this flag,
  low-risk agent tasks would be worst-hit. Zero runs → passes.
- **`require_independent_reviewer`** — unchanged Phase 8 semantics; only the flag *read* moved to
  `resolveTaskPolicy()`.
- **`enforce_scope`** — blocks on out-of-scope changed files, and **fails closed** when a manifest is
  set but couldn't be checked (unresolvable repo / failed diff). No manifest → no problem: the flag
  enforces a *declared* scope, it doesn't itself require one.
- **`enforce_repo_binding`** — blocks on repo/branch mismatch, and **fails closed** on
  `checked:false`. Deliberately excludes `unrelatedDirtyFiles` (that belongs to
  `require_clean_worktree`, which has its own escape hatch).
- **`require_clean_worktree`** — any dirty/untracked file in **the task's own repo**
  (`resolveTaskRepoRoot`), not the caller's cwd, so `importFromMarkdown` enforces it identically.
  Git-ignored paths are already excluded by `changedFilesSince()`, so build output never blocks.
  Unresolvable repo → fails closed.
- **`require_verification_success`** — requires ≥1 run with `exit_code = 0` at the current HEAD. Zero
  runs blocks; only-stale blocks; only-failing-fresh blocks. **Reads `verification_runs` only — never
  GitHub Actions or any CI system** (see the Section 5 amendment on the `require_ci_success` rename).
- **`require_human_approval`** — STEP C inside `reviewProblems()` (so the git state and the current
  valid review are computed once, not twice). Requires a currently-valid `approved` review whose
  reviewer principal is `type='human'`. Independent of `require_independent_reviewer`. **See Section
  8 risk 18: this is a no-op in local-trust mode.**

With a flag `false`, the three dimensions that warn today (stale runs, scope drift, repo-binding
mismatch) keep emitting exactly those `console.error` warnings from `src/commands/done.ts`, byte for
byte. That invariant is what makes the all-false `LEGACY_POLICY` literally today's behavior, and it
is pinned by the untouched `done.test.ts` / `scope.test.ts` / `repo-binding.test.ts` /
`done.independent-review.test.ts` suites plus the lenient half of every pair in
`test/commands/done.policy-gates.test.ts`.

### Error-message contract

Every fail-closed problem line names its exact escape hatch — `aiqa policy set <id> --<flag>=false`
— derived once from `POLICY_COLUMNS` (`policyDisableHint()`), so an error can never name a spelling
the CLI parser doesn't accept. Asserted by string match for all seven flags. The
`enforce_repo_binding` + no-repo-declared case additionally says *"set --repo on the task or `aiqa
project set --repo`, or disable this gate with ..."* instead of echoing the raw reason, because
turning that flag on
for a repo-less task would otherwise brick it with no stated way forward.

### CLI

```
aiqa policy set <task-id> [--require-fresh-verification[=true|false]] [--require-independent-reviewer[=...]]
                          [--enforce-scope[=...]] [--enforce-repo-binding[=...]]
                          [--require-clean-worktree[=...]] [--require-verification-success[=...]]
                          [--require-human-approval[=...]]
aiqa policy show <task-id> [--json]
```

One parser loop over `POLICY_KEYS` replaces the old hand-rolled single-flag parse. **PARTIAL
OVERLAY**, matching `upsertProjectProfile()`: only flags present on the command line change; with no
row yet the base is `LEGACY_POLICY`, so `--enforce-scope` on a legacy task never silently tightens
the other six. A `policy set` with zero policy flags is rejected rather than writing an all-false
row. `policy show` exists because with seven flags there is otherwise no way to inspect the resolved
policy — exactly what an operator debugging a blocked `aiqa done` needs. Both stay
`admin:policies`-scoped. `runPolicySet` still accepts the Phase 8 `boolean` argument shape, so
`test/commands/done.independent-review.test.ts` needed zero edits. **No new HTTP routes this phase**
(see Section 9 item 9's Phase 13 commitments).

## 12. Phase 10: Task Kinds, Workflows, and Trust Zones (shipped)

Phase 10 ships 11 task kinds — `bug`, `feature`, `regression`, `research`, `maintenance`, `review`,
`decision`, `personal`, `communication`, `finance`, and `operations` — by widening the existing
`tasks.type` column. There is no new `kind` column. The five workflows are derived from kind, with no
`tasks.workflow` column and per-task workflow overrides deferred: `development` serves `bug`,
`feature`, and `regression`; `general` serves `research`, `maintenance`, `review`, `decision`, and
`personal`; `communication`, `finance`, and `operations` each have their named workflow.

The pipelines are derived from those workflow definitions:

- `development`: `backlog -> ready_for_ai -> in_progress -> ready_for_manual_test ->
  manual_test_failed -> needs_regression -> ready_for_final_review -> done`
- `general`, `communication`, and `finance`: `backlog -> ready_for_ai -> in_progress ->
  ready_for_final_review -> done`
- `operations`: `backlog -> ready_for_ai -> in_progress -> verifying -> rolled_back ->
  ready_for_final_review -> done`

`STATUSES` is derived from the union of all pipeline statuses plus `UNIVERSAL_STATUSES`
(`blocked`, `archived`). The transition graph generates five edge classes: (1) every forward skip
within a pipeline, (2) backward re-entry to earlier workflow stages, (3) pipeline statuses to
`blocked` except `done`, (4) pipeline statuses to `archived` plus `blocked -> archived`, and (5)
`blocked` to the fixed workflow re-entry set plus `archived -> backlog`. The identity edge is always
legal and is handled separately, so unchanged-status writes remain valid.

`updateTask` is the single transition authority, not `runMove`: pass/fail/done and every other
status-writing path already converge there, so one chokepoint enforces the graph without parallel
command-specific implementations. `MOVE_FORBIDDEN_TARGETS` keeps `done`, `manual_test_failed`, and
`needs_regression` owned by their dedicated commands. `aiqa move --force` requires `admin:policies`
and lifts only the edge-graph check; it never lifts membership validation, the command fence, the
lease gate, or CAS/version checking.

Trust-zone placement uses the operator vocabulary from `AIQA_ZONES` (example defaults `personal`,
`finance`, `ops`, `team-a`, `team-b`), always plus `local` as `DEFAULT_ZONE` and `recovered`. Token zone values are
validated when a token is minted, not only when it is later used for authorization. The one-time
`tasks`/`task_templates` rebuild used `VACUUM INTO` for a recoverable backup and asserted
`PRAGMA foreign_key_check`. Because the rebuild dropped the old static type/status `CHECK`s,
app-level validation now rejects unknown kinds and statuses and validates status membership against
the kind's workflow on every write.

### Phase 10 limitations and risks

- **Import graph exemption:** `importFromMarkdown` is deliberately exempt from the transition graph;
  it validates membership only so a hand-edited or restored projection can repair a status without
  solving a current-state edge puzzle. It still rejects status changes into `manual_test_failed` or
  `needs_regression` because those statuses have no shared gate outside their owning commands, while
  `done` is intentionally allowed through the fence and checked by the shared `doneProblems` gate.
  Unknown kinds are rejected, and the whole transaction aborts on either violation.
- **Unreachable operations states:** `verifying` and `rolled_back` are unreachable by `aiqa next`
  because no operations-shaped role exists yet.
- **Archived restart:** `archived` exits only to `backlog`, not to the task's former status.
- **Blocked re-entry:** `blocked` returns to a fixed workflow re-entry set, not its prior status;
  `statusAfterHistoryEntry` is best-effort and parses untrusted markdown, so deriving authorization
  from it would be a trust hole.

## 13. Phase 11: Generic External Task Links (shipped)

Migration `006_task_links.sql` adds `task_links` with `id`, monotonic unique `seq`, `task_id`,
free-form `system` and `relation`, `external_id`, optional `url`, JSON-text `metadata`, and
`created_at`. `(task_id, system, relation, external_id)` is unique. The task and external-lookup
indexes live in migration 006 with `IF NOT EXISTS`, matching migrations 003/004/005; this is a new
table, so no `ensureColumn()` path is involved.

`system` and `relation` are application-validated slugs matching
`^[a-z0-9]+(-[a-z0-9]+)*$`, not a closed enum. The brief's intended semantic pairs are
`github/issue`, `github/pull_request`, `linear/issue`, `tasks/task`,
`chat/message`, `dms/document`, `budget/transaction`, and `notes/note`. Because the
required slug grammar forbids underscores, the accepted wire spelling for `pull_request` is
`pull-request`. None of these names appear in core branching. Phase 11 stores links only: it
contains no provider client, synchronization, webhook, or outbound call.

The CLI adds `aiqa link add|list|rm` while preserving the pre-existing internal parent/related
`aiqa link` forms. The versioned API adds `POST /api/v1/tasks/:id/links`, `GET
/api/v1/tasks/:id/links`, and `DELETE /api/v1/tasks/:id/links`, using the existing
`task:update`/`task:read` scopes, task-zone checks, and optional/off/optional idempotency modes
respectively. `link.add` and `link.remove` events contain only `task_id`, `system`, `relation`, and
`external_id`; URL and metadata are excluded because the event stream is git committed.

### Review findings

- **Finding B — deliberate CLI output:** `aiqa link list` prints `url`, and `--json` prints `url`
  and `metadata`; this is deliberate and must not be changed. Events are swept into a
  git-committed `events.jsonl` without the user asking, which is why URL/metadata are excluded from
  event details. `aiqa link list` is an explicit user query for exactly that data; withholding it
  would make the feature useless. This mirrors existing precedent: `aiqa principal token mint`
  deliberately prints a raw token once, and `aiqa show` prints task bodies that may contain
  anything. Residual risk: captured terminal or CI logs contain whatever was printed, so a URL
  carrying a token should not be stored in a link if the operator captures logs to an untrusted
  destination.

- **Finding C — pre-existing systemic mapper leakage:** `mapTaskLinkError`, `mapReviewError`, and
  `mapLeaseError` fall back to returning raw `err.message` for unexpected internal errors such as
  `database is locked` or `no such table: ...`. This is pre-existing and systemic across all three
  mappers, not introduced by Phase 11. It is deliberately not patched here because fixing one
  mapper while the other two still leak would be inconsistent and would not close the hole. Phase
  16 commitment: centralized secret redaction must make all v1 error mappers return a generic
  message plus a `requestId` for unexpected errors, with the real message only in the protected
  server log, matching the discipline Phase 5 established for service-mode 5xx responses.

### Compatibility and limitations

- **Additive legacy decision:** `tasks.github_issue`, `tasks.linear_id`, and `tasks.pr` remain the
  authoritative fields for their existing CLI, HTTP, and Markdown-projection behavior. Phase 11
  does no backfill or bidirectional mirroring into `task_links`; the two models live alongside each
  other, following Phase 6's lease precedent. A backfill, consumer cutover, and eventual legacy-field
  removal are deferred to a separately reviewed later phase.
- **Projection exclusion:** `task_links` stays out of `renderTaskMarkdown`, like leases, attempts,
  verification runs, reviews, and zone. SQLite remains authoritative; avoiding a second writable
  representation prevents import/export from inventing link synchronization semantics.
- **External-ID redaction:** secret-shaped `externalId` values are sanitized before storage, and
  the same sanitizer is applied during removal. Ordinary IDs therefore preserve identity, but
  distinct secret-shaped IDs can collapse to the redacted sentinel and become indistinguishable.
- **Opaque content:** URL is stored as supplied. Metadata is checked for valid JSON and capped at
  8192 characters through the core cap/constants, never executed or interpreted; Phase 11 defines
  no metadata schema or URL safety policy.
- **No synchronization:** link rows can become stale when external objects move or disappear. Core
  does not verify or refresh them.

## 14. Phase 12: Transactional Outbox (shipped)

Migration `007_outbox.sql` adds a new `outbox` table with `id`, monotonic unique `seq`,
`event_type`, `aggregate_type`, `aggregate_id`, JSON-text `payload`, unique
`idempotency_key`, `attempts`, `available_at`, nullable `published_at`, bounded `last_error`, and
`created_at`. Its due-row index supports `published_at IS NULL AND available_at <= now ORDER BY seq`.
Migrations 001–006 remain checksum-frozen; this new table uses a new numbered migration rather than
`ensureColumn()`. Outbox rows stay OUT of `renderTaskMarkdown`, matching leases, attempts,
verification runs, reviews, zone, and task links.

The hard invariant is transactional: each wired domain mutation inserts its outbox row in the same
SQLite transaction as the mutation. A failed transaction leaves neither row. This is true for task
creation, status transitions, the legacy task claim CAS, lease-expiry reclaim, attempt start/end,
and review submission. `deleteTaskRows()` deliberately does not delete outbox rows: `aggregate_id`
has no foreign key, because a durable notification must survive deletion of its aggregate.

Core contains no Telegram, n8n, GitHub, or other vendor client and never branches on a
vendor name. `src/core/outbox.ts` exposes a pluggable adapter interface plus an in-process no-op and
logging adapter; this phase makes no outbound network call. The publisher is invoked explicitly by
`aiqa outbox publish`, never by a timer, interval, or background thread. It reserves oldest due rows
inside an `.immediate()` transaction by moving `available_at` to a bounded claim lease, then marks
successes with `published_at`. Failures increment `attempts`, truncate the adapter error to 1000
characters, and use exponential backoff of 1s, 2s, 4s, capped at 1 hour. `aiqa outbox retry <id>`
refuses to reset an unpublished row whose future `available_at` is still its claim lease; failed rows
remain explicitly retryable, and an expired claim is stale and reclaimable. `aiqa outbox prune
[--older-than-days <n>]` is a manual, admin-scoped retention operation (default 30 days) that deletes
only rows with `published_at IS NOT NULL` older than the cutoff; no timer or background thread runs it.

The claim lease is a bounded stale-reclaim guard, not a fencing token. If an adapter runs longer than
the one-hour `OUTBOX_CLAIM_LEASE_MS`, another publisher can reclaim the row and invoke the adapter
concurrently before the first publisher records `published_at`; external delivery is therefore
at-least-once and adapters must complete within the lease or deduplicate by outbox event identity.
The current schema has no in-flight owner, heartbeat, or fencing token, so this residual cannot be
closed without a schema/API change.

Outbox payloads are metadata only: identifiers and enum-ish values such as task/attempt/review ids,
state, outcome, verdict, and session identifiers. They never carry raw tokens, lease tokens, review
findings, task-link URLs/metadata, bodies, or free-text error content. The deterministic
idempotency key is `event_type:aggregate_type:aggregate_id:discriminator`; the discriminator is a
stable occurrence marker (creation marker, task version, or generated attempt/lease/review id), so
duplicate inserts are rejected while later occurrences remain distinct.

Wired event types and exact triggers:

- `task.created` — `createTask()` after the task/policy insert.
- `task.ready_for_ai`, `task.blocked`, `task.completed` — `updateTask()` when the corresponding
  status transition commits.
- `task.claimed` — `claimTask()` after its legacy claimed-by CAS succeeds; its discriminator is the
  AUTOINCREMENT `events.id` inserted for that claim, not the caller-provided lease expiry.
- `task.lease_expired` — `claimTaskLease()` when an expired lease is reclaimed.
- `attempt.started`, `attempt.completed` — `openAttemptRow()` and `closeAttemptRow()` inside the
  existing update transaction.
- `review.completed` — `submitReview()` after the review row is inserted.

`review.requested` is omitted honestly: this codebase has no existing review-request action or
mutation to trigger it, and Phase 12 does not fabricate one. HTTP is also deliberately deferred;
Phase 13 owns the full `/api/v1` surface. The outbox ships ahead of any real external consumer,
matching the earlier phases that shipped capabilities before their consumers; the no-op adapter and
tests are the validation for this phase.

## 15. Phase 13: Versioned Remote API (shipped)

`/api/v1` now exposes the complete remote surface additively, through the existing security,
scope, zone, and idempotency pipeline. Existing Phase 5–11 routes remain in the ordered table;
Phase 13 adds health, task collection/create/patch/transition/comments/evidence/verifications/
completion, cursor-paginated events and projects, and principal/token administration. The full
route inventory, request/response shapes, auth schemes, scopes, and idempotency modes are kept in
`docs/api/openapi.yaml`, with a bidirectional drift test against `API_V1_ROUTES`.

The deferred Phase 11 mapper fix is closed systemically: `mapV1Error()` is the single mapper used
by lease, review, task-link, and new v1 handlers. Typed domain conflicts remain actionable (404,
403, 409, and validation 400s); unexpected failures are logged server-side with their stack and
return only `{error: "Internal error", code: "internal", requestId}`. Result normalization also
sanitizes legacy `/api.ts` handlers reused by v1 so their raw unexpected 400 messages cannot leak.

Task and event pagination use `tasks.seq` and `events.id` as forward-only cursors (`seq/id > cursor`,
ordered ascending), so inserts after a page do not repeat earlier rows; `limit` is capped at 100 and
the cursor is always the last row actually returned, never the lookahead row. Projects, principals,
per-task links, and per-task reviews are capped at 100; `cap` and `truncated` appear only when a page
was actually truncated, preserving the normal response shapes. Task-scoped reads and writes enforce
the task placement zone: foreign-zone task access returns an indistinguishable 404 because
a 404 must not leak data between zones; scope-denied access within a visible zone
remains 403.
Principal reads contain no token hashes or raw tokens. PAT minting returns the raw token exactly once;
idempotent replays return metadata plus `secretShownOnce: true`, and the raw PAT is never persisted in
`idempotency_records`. Audit events remain metadata-only.

The loopback shared-token admin carve-out is verified end to end for principal creation and token
minting: shared-token auth receives 403 despite its full local scope grant, while real PATs with
`admin:principals`/`admin:tokens` proceed. Phase 16 closes the systematic payload-redaction and
mapper re-audit commitment for this phase. At the time of Phase 13, the remote CLI and MCP consumer
were deferred; both shipped in later sections. This phase does not rewrite the dispatcher, legacy
`/api/*` table, or idempotency primitives.

## 16. Phase 14: Remote CLI (shipped)

The CLI now selects remote mode when `AIQA_URL` is set, for example:

```sh
AIQA_URL=https://aiqa.<tailnet>.ts.net
AIQA_TOKEN_FILE=/run/credentials/aiqa-token
```

Remote requests are centralized in `src/core/remote.ts`; command handlers do not open SQLite or
reimplement core validation, workflow, policy, zone, or lease rules. The bearer PAT is read from
`AIQA_TOKEN_FILE` (preferred) or `AIQA_TOKEN`, with surrounding/trailing whitespace trimmed. Tokens
are never accepted from argv, logged, or included in errors. `AIQA_TOKEN_FILE` is the recommended
deployment discipline so credentials stay outside shell history and process listings.

Remote-capable commands are: `list`, `show`, `new`, `move`, `done`, `comment`, `attach --file`,
`verify` (local form; remote mode also accepts `verify record`), `lease acquire|heartbeat|release|abandon|force-release`, `review
submit|list`, `link add|list|rm`, `project list`, `principal list|add`, and `principal token
mint|revoke`. Their response adapters preserve the local CLI's JSON shapes where JSON is supported;
the raw API envelope is not exposed to callers.

Remote mode explicitly gates every other command, including local `next` candidate selection,
`lease list`, project profile mutation/show/delete, principal disable/token list, hierarchy links,
policy/scope/zone/template/check/criteria/test-plan, DB/import/export/search/stats/git/outbox/
papercut commands, and server/init commands. `lease acquire` is the remote equivalent of the v1
task-claim operation; the Phase 13 API has no candidate-selection route, so `next` remains gated
rather than duplicating selection logic in the client.

Every remote mutation sends an `Idempotency-Key` generated with `crypto.randomUUID()` once per CLI
invocation. Network retries reuse that same key, while a new invocation gets a new key. This matches
the Phase 7 server-side idempotency contract and prevents a lost response from double-applying a
mutation.

HTTP failures map to operator-safe CLI errors: 401 asks the operator to check `AIQA_TOKEN_FILE`,
403 preserves the server's scope/zone message, 404 reports not found, 409 preserves the conflict
message, other 4xx responses preserve the server validation message, and 5xx responses report a
generic failure plus the server `requestId` without exposing the raw response or stack. Remote
candidate selection/`next`, project profile writes, and full evidence download/list parity remain
unsupported; the Phase 15 MCP consumer is shipped.

### Phase 14-FIX security and parity commitments

- `AIQA_URL` must use `https://` for non-loopback hosts; `http://` is allowed for `localhost`,
  `127.0.0.1`, and `::1`. Embedded URL credentials and non-HTTP(S) schemes are rejected. An
  explicit `AIQA_ALLOW_INSECURE_URL=1` opt-in is required for non-loopback cleartext and emits a
  warning that the bearer token crosses the network unencrypted.
- Fetch and response-read failures are converted to fresh, sanitized errors with no raw `cause` or
  request/header reference. Requests have a 30-second default timeout, overrideable with
  `AIQA_REMOTE_TIMEOUT_MS`, and responses are capped at 10 MiB, overrideable with
  `AIQA_REMOTE_MAX_BODY_BYTES`.
- Remote JSON maps the v1 task `parent`/`children` hierarchy and fetches v1 `GET /tasks/:id/reviews`.
  v1 has no dependency, related-task, verification-read, attempt, or scope-read endpoint, so
  `dependsOn`, `blocks`, `related`, `verificationRuns`, `attempts`, and `scopeCheck` are omitted;
  remote show and list include `blocked` and `childProgress` when the v1 response provides them; fields
  with no v1 endpoint remain omitted rather than fabricated.
- **Phase 16 commitment — central verification-output redaction (closed):** `aiqa verify <id>
  --cmd ...` routes command text and command output through the central secret redactor before
  remote transmission and persistence. No Phase 14-local partial redactor was added.

## Phase 15 (shipped)

`aiqa mcp` exposes exactly fourteen AIQA tools over stdio JSON-RPC, implemented directly without an
MCP SDK or runtime dependency. The adapter is a thin route/payload bridge: tool arguments mirror the
corresponding `/api/v1` request shapes, `taskId` is the common task identifier, and policy, workflow,
scope, zone, lease, and validation decisions remain in existing core/API code.

With `AIQA_URL` set, the adapter uses `src/core/remote.ts` and reads authentication only from
`AIQA_TOKEN_FILE` or `AIQA_TOKEN`; otherwise it invokes the existing v1 handlers in-process against
local core without opening a network listener. Mutating invocations generate one idempotency key and
reuse it for transport retries. The MCP surface contains no shell, SQL, arbitrary file, URL-fetch, or
workflow-execution escape hatch. Unexpected failures are generic with a request id; actionable 4xx
responses retain their API message. Phase 16 now redacts verification-command input/output through
the shared redaction module before MCP or remote/API persistence.

### Phase 15-FIX security review dispositions

- MCP task-create repository paths are constrained to `process.cwd()` or the explicit
  `AIQA_MCP_REPO_ROOTS` allow-list; supplied paths are checked after `realpath`, so traversal and
  symlinks resolving outside an allowed root cannot redirect core git inspection.
- Tool-supplied secret-shaped arguments are redacted from MCP error content; reads omit
  `Idempotency-Key`, while mutations retain duplicate-invocation key reuse with bounded storage.
  MCP input lines and serialized tool results are bounded by the documented limits.
- Explicit MCP review/link reads intentionally return requested review `findings` and task-link
  `url`/`metadata`; git-committed EVENTS exclude those fields. MCP transcript handling is outside
  AIQA's control, so operators must not store secrets in those fields.

## 17. Phase 16: Centralized Capture-Time Secret Redaction (shipped)

Phase 16 adds one central redaction module, `src/core/redact.ts`, and makes service mode delegate to
it. The module provides string/text redaction, recursive object/array redaction, JSON-text redaction,
and header redaction. Detection covers AIQA PATs and lease tokens, bearer/JWT material, generic `api_` and `rt_` opaque
keys, Linear `lin_api_`/`lin_oauth_` keys, GitHub and OpenAI/Anthropic token shapes, AWS and Slack token shapes, OAuth refresh tokens, cookie headers,
PEM private keys, secret-shaped assignments and environment names, and URL user-info credentials.

Redaction now happens at capture time for durable writers: event details before `JSON.stringify`,
verification commands and output before DB storage or wire output, attempt summaries, review
findings, evidence captions and metadata, task-link URLs and metadata, outbox payloads and bounded
`last_error`, idempotency response bodies, and touched task/user text seams. The goal is that future
projections inherit sanitized data rather than relying on every reader to remember a scrub step.

Egress paths also use the same module: `events.jsonl` projection redacts parsed details and corrupt
raw placeholders, HTTP/v1 error logs and safe response JSON are scrubbed, remote request
bodies/results/errors/output are scrubbed, and MCP result/error envelopes omit secret-key fields
recursively. The only credential exceptions are the exact top-level `leaseToken` field on successful
task-claim responses, remote claim responses, MCP task-claim responses, and remote
heartbeat/release/abandon/move request bodies; general response objects remain shape-redacted.

This explicitly closes two earlier commitments:

- Phase 14's verification-output commitment: remote verification command text and output are
  redacted before transmission and before API persistence.
- Phase 13's systematic payload-redaction / mapper re-audit commitment: v1 mapper logs, expected
  errors, unexpected errors, and response normalization now pass through the central redaction layer,
  and the Phase 6–15 durable payload seams were re-audited.

Limits remain explicit: Phase 16 does not backfill historical rows that already contained secrets,
does not inspect opaque binary PNG contents, and only covers known token/credential shapes plus the
narrow password-field shape rule. MCP operator transcripts remain outside AIQA's control. Migration
SQL contains no free-form capture path; future migration fields carrying user text must pass through
the same writer redaction before insertion. Ordinary prose such as discussions of token buckets,
passwordless auth, or API-key naming conventions is preserved unless it contains a secret-shaped value.

## 18. Phase 17: Deployment, Recovery, and Integration Documentation (shipped)

Phase 17 is documentation-only. It adds operator and integration contracts for the shipped service-mode,
WAL, rebuild-backup, principal/lease, outbox, `/api/v1`, MCP, and redaction behavior:

- `docs/deployment/tailscale-service.md` — loopback-only topology, Tailscale Serve TLS, origin/URL
  configuration, trusted-proxy allowlisting, display-only identity headers, and ACL guidance.
- `docs/deployment/systemd.md` — dedicated-user unit, `LoadCredential=`, file-based secrets, SOPS/age,
  hardening, and the service-mode environment reference.
- `docs/deployment/backup-and-restore.md` — WAL-safe `VACUUM INTO`, sidecars, retained Phase 10 `.bak`,
  restore drill, token/principal rotation, lease recovery, and outbox replay.
- `docs/security/threat-model.md` — trust boundaries, shipped controls, and plan-recorded residual risk.
- `docs/integrations/n8n.md` — vendor-neutral external-consumer guidance.

Open items recorded rather than implemented: n8n adapter processes and webhook/consumer
plumbing do not exist; the shipped outbox publisher remains a no-op adapter; no generic `task.updated`
or `review.requested` event exists; external adapters must provide provenance/deduplication state;
`AIQA_SIGNING_KEY_FILE` remains reserved and unimplemented; Phase 16 does not backfill historical
secret-bearing rows; and the legacy `/api/*` CAS/idempotency limitations remain.
