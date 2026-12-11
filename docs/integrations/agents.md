# Coding agent integration

A coding agent uses aiqa through the `aiqa` CLI. This guide adds three parts to an agent setup:

1. two skills that teach the agent the CLI;
2. a rule block for the global instruction file, so that the agent files tickets without a request;
3. an optional Stop hook for Claude Code that reminds the agent of the intake audit.

All three parts are plain files in this repository. They add no package. The agent needs `aiqa`
on its `PATH` and a workspace (`aiqa init`). An agent that speaks MCP can use the
[MCP server](mcp.md) in addition.

```mermaid
flowchart LR
  rule["Rule block in CLAUDE.md or AGENTS.md"] --> agent["Coding agent"]
  skills["Skills: ai-qa-kanban, papercut"] --> agent
  hook["Stop hook (optional)"] --> agent
  agent -- "aiqa CLI" --> ws[("aiqa workspace")]
  agent -. "aiqa mcp (optional)" .-> ws
```

Tickets and papercuts are plain text in the local workspace (`~/.aiqa`). Tell the agent to keep
credentials and confidential log lines out of titles, descriptions and attachments.

## Set up in four steps

1. Install aiqa and run `aiqa init`. See [Getting started](../user/getting-started.md).
2. Copy the skills (see [Skills](#skills)).
3. Add the rule block to the global instruction file (see [Rule block](#rule-block)).
4. Optional: register the Stop hook (see [Stop hook](#stop-hook-for-claude-code)) and the
   [MCP server](mcp.md#set-up-claude-code).

Then ask the agent to file a test ticket. It should run `aiqa new ...` and print the id.

## Skills

| Skill | Path | Purpose |
|---|---|---|
| `ai-qa-kanban` | `skills/ai-qa-kanban/SKILL.md` | The full workflow: intake, handoff, manual test, regression, final review, the command map. |
| `papercut` | `skills/papercut/SKILL.md` | Logs one piece of workflow friction with `aiqa papercut add`. |

Copy the two directories into the skill directory of the agent. For Claude Code:

```sh
mkdir -p ~/.claude/skills && cp -R skills/ai-qa-kanban skills/papercut ~/.claude/skills/
```

Copy them again after an update of this repository. The skills name only `aiqa` commands, so they
work in every repository.

## Rule block

A skill loads only when the agent decides that it applies. The rule block makes the two most
frequent actions a standing rule. Add it to the global instruction file of the agent (`CLAUDE.md`,
`AGENTS.md`):

```markdown
- `aiqa` is the tracker. A bug, feature request, or manual test result from the user:
  `aiqa new <kind> --project <repo> --title <t> --description <d>`, or update the existing id.
- Workflow or tooling friction (a dead-end tool call, a flaky command, a misleading error,
  undocumented setup): `aiqa papercut add --category <c> --project <repo> --message "<tried -> blocked>"`.
  Log it and continue. Do not stop to fix it.
- Load the `ai-qa-kanban` skill only to create or change tickets beyond these commands.
```

Keep the rule block and the `ai-qa-kanban` skill in sync when a command changes.

## Stop hook for Claude Code

`hooks/aiqa-stop-gate.sh` is a Claude Code `Stop` hook. It blocks a stop one time when both
conditions are true since the last audit point:

- a tool changed a file (Edit, MultiEdit, Write, NotebookEdit, an MCP tool named like
  patch/write/edit, or a command that contains `git commit`);
- no mutating `aiqa` command ran (a command that changes a task, a papercut, a project profile or
  a template).

```mermaid
flowchart TD
  stop["Agent wants to stop"] --> wrote{"A tool changed a file since the last audit point?"}
  wrote -- no --> allow["Stop"]
  wrote -- yes --> filed{"A mutating aiqa command ran since then?"}
  filed -- yes --> allow
  filed -- no --> quiet{"Blocked within AIQA_STOP_GATE_MIN_INTERVAL?"}
  quiet -- yes --> allow
  quiet -- no --> block["Block once: run the intake audit"]
  block --> answer["Agent files tickets, then writes the audit line"]
  answer --> allow
```

The hook reads the tool calls of the transcript. It does not read their results: a command that
`aiqa` refused counts too.

The agent then checks for unfiled bugs, feature requests, test results and papercuts. It answers
with `aiqa audit: filed <ID>` or `aiqa audit: nothing to file` on a line of its own. The section
"Stop audit contract" of the `ai-qa-kanban` skill holds the checklist.

The hook is a reminder. On an error it lets the stop pass and writes one line to stderr. It skips
a transcript line that it cannot parse. It needs `bash` and `python3`.

Add it to the `hooks` block of `~/.claude/settings.json` with the absolute path of your checkout.
Keep the hooks that the file already has. Put the path in escaped quotes when it contains a space.

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "/path/to/aiqa/hooks/aiqa-stop-gate.sh", "timeout": 20 }
        ]
      }
    ]
  }
}
```

Do not register it for `SubagentStop`. The final message of a subagent is its result, and the
audit line would replace it.

### Settings

Set these environment variables in the `env` block of `settings.json` or in front of the command.

| Variable | Default | Effect |
|---|---|---|
| `AIQA_STOP_GATE_MIN_INTERVAL` | `3600` | Seconds of silence after a block. Each block costs one more model turn. |
| `AIQA_STOP_GATE_IGNORE_PATHS` | empty | Path fragments, separated by `:`. A write does not count when each of its target paths contains one fragment. The hook compares the path text and does not resolve symbolic links. Use it for a notes folder that is not tracked work, for example `/notes-vault/`. |
| `AIQA_STOP_GATE_IGNORE_TOOLS` | empty | Regular expression. A tool whose name matches never counts as a write, also not for `git commit`. Example: `^mcp__notes__`. |

The hook keeps its state in `${TMPDIR:-/tmp}/aiqa-stop-gate/`, one small file for each session. It
uses the directory only when the directory belongs to the current user and no other user can
write to it. On a machine with a shared `/tmp` and several users of the hook, set `TMPDIR` to a
directory of your own.

### Test

```sh
hooks/test-aiqa-stop-gate.sh
```

The harness sends payloads to the hook and checks the answers. `bun test` runs it through
`test/hooks/stop-gate.test.ts`.

## Daily use

The agent loop and the daily steps for an agent are in [Workflow](../user/workflow.md#the-agent-loop).
In short:

```sh
aiqa next --role implementer --project <repo> --json
aiqa context <id> --for implementer
aiqa move <id> in_progress
aiqa verify <id> --cmd "<test command>"
aiqa move <id> ready_for_manual_test
```
