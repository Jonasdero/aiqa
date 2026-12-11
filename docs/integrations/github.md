# GitHub Issues sync

`aiqa github sync` syncs one aiqa project with one GitHub repository in both directions. It uses the
`gh` CLI. Sync is off by default, runs per project, and works only in local mode. Remote mode
refuses `aiqa github`.

## Set up

1. Sign in to GitHub:

   ```sh
   gh auth login
   ```

2. Turn sync on for a project. The time of this call is the cutoff: aiqa never syncs older items.

   ```sh
   aiqa project set <project> --github <owner>/<repo>
   ```

3. Preview the first run. This run reads only:

   ```sh
   aiqa github sync --project <project> --dry-run
   ```

4. Run the sync. Run it again whenever you want, for example from a timer:

   ```sh
   aiqa github sync --project <project>
   ```

5. To turn sync off:

   ```sh
   aiqa project set <project> --github off
   ```

## What moves where

```mermaid
flowchart LR
  subgraph aiqa
    task["Open task"]
  end
  subgraph GitHub
    issue["Issue"]
  end
  task -- "title, Context, status label, open or closed, comments" --> issue
  issue -- "new comments, close and reopen, new issues by members" --> task
```

**aiqa to GitHub**

- Open tasks become issues, at most 50 new issues per run. The rest waits (`deferred`).
- aiqa sends the title, the `## Context` section, the status as an `aiqa:<status>` label, the open or
  closed state, and comments. It never sends links, history or evidence.
- aiqa removes secrets, email addresses and home paths from the text first.

**GitHub to aiqa**

- New comments, close and reopen, and new issues that others open.
- A new issue becomes a task. The `bug` label gives `bug`, the `enhancement` label gives `feature`,
  other issues give `research`. The risk is the project default or `medium`.
- aiqa takes text only from issues and comments by an owner, member or collaborator of the
  repository. It skips other authors and reports `#N (author not a member)`.
- Issues from before the opt-in are not imported.

**Status mapping**

| GitHub event | aiqa status |
| --- | --- |
| Closed as completed | `ready_for_final_review` |
| Closed as not planned | `archived` |
| Reopened | `backlog` |

Only `aiqa done` sets `done`.

## Conflicts and safety

- Title and Context sync both ways. When both sides changed, the aiqa text wins. aiqa saves the
  overwritten GitHub text as a comment on the issue.
- The zones and kinds `personal` and `finance` never sync. Another zone with sensitive content syncs
  like any other zone, so pick these names for private tasks.
- Hidden `aiqa:` markers on pushed comments, conflict copies and new issues stop duplicates after a
  crash and a retry.
- Titles over 256 characters are cut on GitHub. The task keeps the full title.
- aiqa wraps `@` mentions and `#N` references in outgoing text in backticks, so nobody gets a
  notification.
- `project set --github`, `github sync` and `github unlink` share one lock. A repository change never
  happens during a sync.
- An issue that belongs to a task (of any project) is never imported or adopted a second time.

## Deleted or moved issues

When an issue was deleted or transferred, run:

```sh
aiqa github unlink <task-id>
```

The next sync creates a new issue. An open issue that still has the footer `Tracked in aiqa as <ID>`
is adopted again, but only when the account that runs the sync created that issue.

## Exit code and retries

The command exits with code 1 when it reports any error. A run with errors does not move the sync
cursor, so you can run it again safely.

## Limits

Not synced: comment edits and deletes, sections other than Context, pull requests.

Known races that aiqa accepts:

- A repository transferred between the check and a write can receive that write.
- In a conflict, a GitHub edit made between the new fetch and the update is overwritten.
