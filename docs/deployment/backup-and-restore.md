# Backup, restore, and recovery

AIQA's authoritative SQLite store lives under `AIQA_HOME` (default `~/.aiqa`). Stop writers before a restore.

```mermaid
flowchart TB
  live[("aiqa.sqlite + WAL")] -- "VACUUM INTO" --> backup[("Self-contained backup")]
  backup --> check{"Integrity ok, foreign keys clean, list matches?"}
  check -- yes --> restore["Stop writers, copy over aiqa.sqlite, start"]
  check -- no --> keep["Keep the live database, take a new backup"]
  md["tasks/*.md"] -. "last resort: aiqa db migrate" .-> live
```

## Back up a local workspace

For one person on one computer:

1. Stop `aiqa serve` and every agent that writes. For a server that `aiqa ui` started, use
   `kill <pid>`.
2. Write a self-contained copy of the database:

   ```sh
   mkdir -p ~/aiqa-backup
   bun -e 'import { Database } from "bun:sqlite"; const [source, target] = process.argv.slice(1); const db = new Database(source); db.exec(`VACUUM INTO '\''${target.replaceAll("'", "''")}'\''`); db.close();' -- ~/.aiqa/aiqa.sqlite ~/aiqa-backup/aiqa.sqlite
   ```

   `VACUUM INTO` refuses to overwrite a file. Remove or rename an old backup first.
3. Check the copy:

   ```sh
   bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); console.log(db.query("PRAGMA integrity_check").get()); db.close();' -- ~/aiqa-backup/aiqa.sqlite
   ```

   The output must be `{ integrity_check: "ok" }`.

To restore, stop all writers. Move `aiqa.sqlite-wal` and `aiqa.sqlite-shm` out of `~/.aiqa`. Copy the
backup to `~/.aiqa/aiqa.sqlite`. Then run `aiqa db doctor`.

With `aiqa git init`, the git audit log also keeps the Markdown history of each task.
`aiqa git restore <id> --from <commit>` restores the editable fields of one task. It does not rewind
the append-only history.

## Consistent backups

WAL is enabled by default. Recent pages may be in `aiqa.sqlite-wal`, with coordination in `aiqa.sqlite-shm`; a plain `cp` of the main file while the database is live is not a consistent snapshot. Use `VACUUM INTO`, which writes a self-contained database:

```sh
mkdir -p /var/lib/aiqa/backup
bun -e 'import { Database } from "bun:sqlite"; const [source, target] = process.argv.slice(1); if (!source || !target) throw new Error("source and target required"); const db = new Database(source); db.exec(`VACUUM INTO '\''${target.replaceAll("'", "''")}'\''`); db.close();' -- /var/lib/aiqa/aiqa.sqlite /var/lib/aiqa/backup/aiqa.sqlite
```

This is why the Phase 10 rebuild uses `VACUUM INTO`, not `fs.copyFileSync`: WAL pages are not all in the main file. The `-wal`/`-shm` sidecars are gitignored by the `aiqa git init` template; they are not independent backups and must not be committed.

## Phase 10 backup

When an older non-empty database needs the one-time Phase 10 `tasks`/`task_templates` rebuild, AIQA writes a retained backup next to the database:

```text
<AIQA_HOME>/aiqa.sqlite.pre-phase10-YYYYMMDDTHHMMSS-milliseconds-pid.bak
```

The timestamp includes UTC time, milliseconds, and process id. It is never auto-deleted. A failed backup aborts the rebuild; a failed `PRAGMA foreign_key_check` instructs the operator to restore the `.bak`. Empty fresh/test databases may not receive one.

## Verifiable restore drill

Example for the systemd layout; run periodically, not only after an incident:

```sh
sudo systemctl stop aiqa.service
mkdir -p /var/lib/aiqa/backup
bun -e 'import { Database } from "bun:sqlite"; const [source, target] = process.argv.slice(1); if (!source || !target) throw new Error("source and target required"); const db = new Database(source); db.exec(`VACUUM INTO '\''${target.replaceAll("'", "''")}'\''`); db.close();' -- /var/lib/aiqa/aiqa.sqlite /var/lib/aiqa/backup/restore-drill.sqlite
bun -e 'import { Database } from "bun:sqlite"; const db = new Database(process.argv[1]); console.log(db.query("PRAGMA integrity_check").get()); console.log(db.query("PRAGMA foreign_key_check").all()); db.close();' -- /var/lib/aiqa/backup/restore-drill.sqlite
drill="$(mktemp -d)"
cp /var/lib/aiqa/backup/restore-drill.sqlite "$drill/aiqa.sqlite"
original="$(mktemp)"; restored="$(mktemp)"
AIQA_HOME=/var/lib/aiqa aiqa list --json > "$original"
AIQA_HOME="$drill" aiqa list --json > "$restored"
diff -u "$original" "$restored"
AIQA_HOME="$drill" aiqa board --json > /dev/null
```

Proceed only when integrity is `ok`, foreign-key output is empty, `diff` has no output, and the board read succeeds. For an actual restore, keep writers stopped, move existing sidecars into the drill directory, copy the verified self-contained backup over `aiqa.sqlite`, then start the unit:

```sh
for sidecar in /var/lib/aiqa/aiqa.sqlite-wal /var/lib/aiqa/aiqa.sqlite-shm; do
  if [ -e "$sidecar" ]; then mv "$sidecar" "$drill/"; fi
done
cp /var/lib/aiqa/backup/restore-drill.sqlite /var/lib/aiqa/aiqa.sqlite
sudo systemctl start aiqa.service
AIQA_HOME=/var/lib/aiqa aiqa list --json
```

## Tokens, principals, leases, and outbox

PATs are shown once. Rotate, distribute through `AIQA_TOKEN_FILE`, then revoke the old token:

```sh
aiqa principal token list PRIN-0002
aiqa principal token mint PRIN-0002 --scopes task:read,task:update,task:transition --zones local
aiqa principal token revoke TOK-0002
aiqa principal disable PRIN-0002
```

Disable is the emergency switch for all tokens; rotation and deactivation are separate operations.

After a worker crash:

```sh
aiqa lease list --active
aiqa lease force-release <lease-id> --reason "worker crashed; operator recovery"
```

Leases also expire naturally. A crashed process holding the global mutation lock can stall lock users for up to 60 seconds before stale-holder recovery.

Outbox delivery is at-least-once. Claim leases last one hour, are not fencing tokens, and can permit concurrent adapter calls after reclaim. Failures back off 1s, 2s, 4s, capped at one hour; consumers must deduplicate by event identity/idempotency key.

```sh
aiqa outbox list --pending --json
aiqa outbox retry OUT-000123
aiqa outbox publish --limit 10
aiqa outbox prune --older-than-days 30
```

The shipped publisher uses a no-op adapter. `retry` refuses an active in-flight claim; `prune` is manual/admin-scoped and removes only already-published rows older than the cutoff.

## Recovery from Markdown only

`aiqa db migrate` rebuilds the database from the Markdown files. Use it only when no database backup
exists. The result is not verified.

```sh
aiqa db migrate --force          # prints what it would delete and import, then stops
aiqa db migrate --force --yes    # takes a backup, deletes all tasks and events, imports tasks/*.md
```

- With `--force --yes`, aiqa first writes a consistent backup to
  `backups/<db file>.bak-migrate-<timestamp>` (the audit log ignores this folder) and prints the
  path. The whole run holds the mutation lock.
- A task file with a missing or wrong `id` cannot be imported. Each run prints a warning with the
  file name. With `--force`, the command stops before it deletes anything while such a file exists.
  Fix or remove the file, then try again.
- The Markdown files do not contain zones, reviews, verification runs, policies, or the test results
  of `aiqa pass` and `aiqa fail`. The command restores none of them.
- A task without a known zone goes to the `recovered` zone. Give no restricted token that zone.
  Wildcard principals can still see it. The command prints the number of these tasks. Run
  `aiqa zone set <id> --zone <zone>` for each one. With `--force`, a task that still exists in the
  database keeps its zone.
- A task marked `done` must pass the Definition-of-Done gate again. The command drops the
  `## Test Result` section first. A task that fails the gate goes back to `backlog`. Run
  `aiqa pass` and `aiqa done` again for it.
