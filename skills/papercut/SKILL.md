---
name: papercut
description: Record minor development friction such as dead-end tool calls, flaky commands, undocumented setup, misleading errors, broken links, or unnecessary workarounds.
allowed-tools: Bash
---

# Papercut

Invoked as a slash command: `/papercut <optional free-text description>`.

This skill logs one piece of minor repository/tooling friction to the `aiqa` papercut backlog. It does not fix anything and it never blocks or pauses other work.

## Steps

1. **Determine the friction.** Use `$ARGUMENTS` (the free text typed after `/papercut`, if any) and/or recent conversation context to identify the specific piece of friction being reported.

2. **Check it qualifies.** Exclude:
   - actual product bugs (a defect in code being written/reviewed — that's a bug, not a papercut),
   - planned/intentional work,
   - expected validation errors,
   - user mistakes.

   If it doesn't qualify, report back "not a papercut" and do nothing else — do not log, do not fix.

3. **Pick exactly one category** from: `tool-failure | documentation | setup | flaky-command | misleading-error | stale-cache | workflow`.

4. **Determine the project name.** Use the current working directory's basename as the default project name. This is a convention, not an enforced registry — `aiqa papercut add --project` takes a free string, and there is no separate project registry the papercut CLI validates against. Use a better signal only if one is clearly available (e.g. the user named a specific project).

5. **Write the message.** One or two factual sentences, in the shape:
   `"<what was being attempted> -> <what got in the way>"`.

6. **Suspected cause (optional).** Only add `--suspected-cause` if there is direct evidence from what was actually observed (e.g. an error message, a log line, a specific file). Never speculate.

7. **Log it:**

   ```
   aiqa papercut add --category "<category>" --project "<project>" --message "<message>" [--suspected-cause "<cause>"] --source <claude|codex>
   ```

   `--source` names who logs the papercut: `claude`, `codex`, `human`, or `hook`. Without it the papercut counts as `human`.

8. **Report** the created `PC-####` id back to the user/caller.

9. **Do not fix the underlying issue.** Only fix it if the user explicitly asks, in the same turn, to also fix it. Otherwise, logging is the entire job of this skill.
