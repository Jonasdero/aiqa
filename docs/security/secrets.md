# Secret redaction

Phase 16 redacts secret-shaped text at capture time, before new data is stored, projected to
`events.jsonl`, returned through remote/API/MCP envelopes, or written to server error logs.

## What is detected

- AIQA PATs and lease tokens: `aiqa_pat_...`, `aiqa_lease_...`
- `Authorization: Bearer ...`, lowercase bearer/JWT-shaped values, OAuth refresh-token shapes, `api_...`, and Linear `lin_api_...`/`lin_oauth_...` keys
- GitHub tokens: `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_...`
- OpenAI/Anthropic-style keys: `sk-...`, `sk-proj-...`, `sk-ant-...`
- AWS access key ids and AWS-named secret fields
- Slack `xox...` and `xapp-...` tokens
- `Cookie:` / `Set-Cookie:` values
- PEM/OpenSSH private-key blocks
- URL credentials such as `https://user:password@example.test/...`
- Assignment or field names that are explicitly secret-like, including `*_TOKEN`, `*_SECRET`,
  `*_KEY`, `*_PASSWORD`, `API_KEY`, `ACCESS_TOKEN`, `REFRESH_TOKEN`, `DATABASE_URL`, and `AWS_*`

Field names are only a signal: values are masked when they match a known credential shape, or when a
password field contains at least eight characters and at least two meaningful character classes
(lowercase, uppercase, digit, or symbol). Long quoted passphrases with spaces are also masked as one
complete value. Ordinary prose and near-misses such as `token: bucket`, `key:value`, `monKEY:value`,
and `password: bucket` remain unchanged.

## Where it is applied

- Event details before `events.detail` JSON is written, and again when `events.jsonl` is projected
  (including corrupt raw-detail placeholders).
- Verification commands/output before durable storage and before remote verification requests.
- Attempt summaries, review findings, evidence captions, task-link URLs/metadata/external IDs, outbox
  payloads and `last_error`, idempotency response bodies, papercut resolution, actor fields, and task
  body/field text at create/update/import chokepoints.
- Service-mode and v1 internal-error logs, API JSON responses where shape-only redaction preserves
  response contracts, remote result/error handling, and MCP result/error envelopes.

## Limits

- Historical rows are not backfilled; Phase 16 protects new captures and new projections.
- Opaque binary PNG contents are not inspected or rewritten.
- Values that do not match a known secret shape are preserved, including under most secret-looking
  field names; the narrow password shape rule is the exception described above.
- The one-time top-level `leaseToken` is preserved only on successful task-claim responses, remote
  claim responses, MCP task-claim responses, and remote heartbeat/release/abandon/move request
  bodies. Other fields remain subject to normal redaction.
- MCP operator transcripts are outside AIQA's control; do not store secrets in transcripted fields
  such as review findings or task-link URLs/metadata.
- Redaction is deterministic masking, not deletion of every possible credential format. New provider
  token families should be added centrally in `src/core/redact.ts`.

## Deliberate raw outputs

These commands/surfaces intentionally print raw values so an operator or client can receive them:
`aiqa principal token mint`, `aiqa lease acquire`, the MCP claim response, and `aiqa link list`
(which explicitly returns the requested link URL). The first three return credentials exactly once;
`aiqa link list` returns the requested URL/value on each explicit query by design. This is the same
deliberate disposition already recorded for `aiqa link list`: withholding an explicitly requested
value would make the operation unusable. Subsequent credential reads expose metadata only where the
API supports it; they do not recover token material.

Residual risk is explicit: captured terminal output, CI logs, or an MCP client transcript can contain
the credential. Treat those artifacts as credential-bearing, protect them accordingly, and rotate or
revoke the credential if exposure is suspected.
