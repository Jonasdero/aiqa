# Web UI

The web UI shows the same workspace as the CLI. It reads and writes through the same core commands,
so a change in the UI is the same as the matching CLI command.

## Open the UI

```sh
aiqa ui                  # opens http://127.0.0.1:4321 in the browser
aiqa ui --port 4400      # another port
aiqa ui --no-open        # prints the URL only
```

`aiqa ui` starts the server when no server runs:

```mermaid
flowchart TD
  start["aiqa ui"] --> probe{"Server answers on the port?"}
  probe -- "yes, same workspace" --> open["Open the browser"]
  probe -- "yes, other program or workspace" --> err["Error: stop it or use --port"]
  probe -- no --> spawn["Start aiqa serve in the background"]
  spawn --> wait{"Answers within 10 s?"}
  wait -- yes --> open
  wait -- no --> fail["Error: run aiqa serve --port to see why"]
```

The background server keeps running after the command ends. The command prints its process id.
Stop it with `kill <pid>`. To see the server log, run the server in the foreground instead:

```sh
aiqa serve --port 4321 --open
```

`aiqa ui` is a local command. It fails with `not supported in remote mode` when `AIQA_URL` is set.
For a shared server, see [Server modes](../deployment/server.md).

## Views

| View | Purpose | Go to |
| --- | --- | --- |
| Inbox | Tasks that wait for a person: To test, To review, Blocked | `g` `i` |
| Activity | What changed since your last visit | `g` `a` |
| Backlog | Send tasks to the agents, move to top, archive | `g` `l` |
| Board | One column per status, drag and drop, optional grouping by epic | `g` `b` |
| Search | Find tasks | `g` `s` |
| Stats | Counts by status and project | `g` `t` |
| Projects | Project profiles | `g` `p` |
| Papercuts | Logged friction | `g` `x` |

## Keys

| Key | Action |
| --- | --- |
| `j` / `k` | Open the next or previous task in the list |
| `p` | Pass the manual test (task in `ready_for_manual_test`) |
| `f` | Fail the manual test; a note is required |
| `d` | Mark done (task in `ready_for_final_review`) |
| `a` | Send a backlog task to the agents (`ready_for_ai`) |
| `t` | Move a backlog task to the top |
| `e` | Archive a backlog task |
| `m` | Move the open task to another status |
| `n` | Write a comment |
| `c` | New task |
| `⌘K` / `Ctrl+K` | Search tasks and views |
| `?` | Show all keys |

After a verdict, the next task opens.

## Other behavior

- The UI follows the light or dark setting of the system.
- The task sheet accepts PNG files as evidence.
- The page asks the server for changes every 3 seconds. It shows changes from other tabs, the CLI
  and agents. There is no push channel.
