#!/usr/bin/env bash
# Claude Code Stop hook: reminds the main agent to run the aiqa intake audit, but
# only when it matters. It blocks a stop ONLY if, since the last audit point,
# (a) a file-changing tool ran AND (b) no mutating aiqa command ran. Otherwise the
# turn ends. Do not register it for SubagentStop: a subagent files no tickets, and
# the audit line would replace its result.
#
# Inputs (Stop hook JSON on stdin): session_id, transcript_path, cwd,
# stop_hook_active, last_assistant_message, hook_event_name.
#
# "File-changing" = Edit/MultiEdit/Write/NotebookEdit, MCP tools named like
# patch/write/edit, or a command containing `git commit`.
# Two optional exceptions, both empty by default:
#   AIQA_STOP_GATE_IGNORE_PATHS  path fragments, separated by ":". A write does not
#     count when every target path (file_path, path, notebook_path, ops[].path;
#     relative paths resolve against the payload cwd) contains one of them.
#     The match is on the path text: a symbolic link is not resolved.
#     Example: a notes vault that is not tracked work.
#   AIQA_STOP_GATE_IGNORE_TOOLS  regular expression. A tool whose name matches
#     never counts as a write, also not for `git commit`.
# "aiqa ran" = a shell command segment that starts a mutating aiqa subcommand
# (not read-only list/show/papercut list, not --help, not quoted text in rg/git commit).
# The gate reads tool calls, not their results: a refused command counts too.
# "Last audit point" = transcript line count stored in
# ${TMPDIR:-/tmp}/aiqa-stop-gate/<session_id> when the gate last blocked; an
# exact-line `aiqa audit: ...` in assistant text also resets the scan.
#
# Time throttle: every block costs one extra model turn that resends the whole
# context. After a block the gate stays silent for AIQA_STOP_GATE_MIN_INTERVAL
# seconds (default 3600). The state file holds "<line count>\n<block epoch>".
#
# {"decision":"block","reason":...} blocks the stop. stop_hook_active is true on
# the continuation caused by our own block (loop guard: never block twice in a row).
#
# Fails OPEN on every error (unparsable payload, missing or unreadable transcript,
# >25MB, a state directory that is not a private directory of this user, invalid
# AIQA_STOP_GATE_IGNORE_TOOLS): one stderr line, exit 0. A transcript line that does
# not parse is skipped. This is a reminder, not a gate.
set -u
python3 -c '
import json, os, re, stat, sys, time

def log(msg):
    sys.stderr.write("aiqa-stop-gate: %s -> allow\n" % msg)

AUDIT_LINE = re.compile(r"aiqa audit: (filed [^\s<>]+|nothing to file)")
AIQA_WRITE_SEG = re.compile(
    r"^\s*(?:[A-Za-z_][A-Za-z0-9_]*=(?:\"[^\"]*\"|\x27[^\x27]*\x27|\S*)\s+)*"
    r"(?:(?:\S+/)?aiqa)\s+"
    r"(?:(?:new|move|mv|delete|pass|fail|done|comment|attach|priority|reorder|verify|check|import|depends)\b"
    r"|papercut\s+(?:add|resolve|ignore|promote)\b"
    r"|regression\s+add\b|criteria\s+add\b|testplan\s+add\b"
    r"|link\s+(?!list\b)\S|review\s+submit\b|(?:policy|scope|zone)\s+set\b"
    r"|project\s+(?:set|delete)\b|template\s+set\b|git\s+restore\b)"
)
HELP_FLAG = re.compile(r"(?:^|\s)(?:-h|--help)(?:\s|$)")
MCPW = re.compile(r"^mcp__.*__.*(patch|write|edit)", re.I)

def is_mutating_aiqa(cmd):
    for seg in re.split(r"&&|\|\||[;|\n]", cmd):
        if AIQA_WRITE_SEG.search(seg) and not HELP_FLAG.search(seg):
            return True
    return False
WRITES = {"Edit", "MultiEdit", "Write", "NotebookEdit"}
GIT_COMMIT = re.compile(r"\bgit\s+commit\b")
IGNORE_PATHS = [p for p in os.environ.get("AIQA_STOP_GATE_IGNORE_PATHS", "").split(":") if p]

def ignored_paths(inp, cwd):
    if not IGNORE_PATHS or not isinstance(inp, dict):
        return False
    items = [inp] + [o for o in (inp.get("ops") if isinstance(inp.get("ops"), list) else []) if isinstance(o, dict)]
    paths = [i[k] for i in items for k in ("file_path", "path", "notebook_path") if isinstance(i.get(k), str) and i.get(k)]
    if not paths:
        return False
    return all(any(f in os.path.normpath(p if os.path.isabs(p) else os.path.join(cwd, p)) for f in IGNORE_PATHS) for p in paths)

def state_dir():
    sdir = os.path.join(os.environ.get("TMPDIR") or "/tmp", "aiqa-stop-gate")
    os.makedirs(sdir, mode=0o700, exist_ok=True)
    st = os.lstat(sdir)
    # In a shared /tmp another user must not be able to put a link here: the state write would follow it.
    if not stat.S_ISDIR(st.st_mode) or (hasattr(os, "getuid") and (st.st_uid != os.getuid() or st.st_mode & 0o022)):
        raise OSError("%s is not a private directory" % sdir)
    return sdir

def main():
    try:
        d = json.load(sys.stdin)
        if not isinstance(d, dict):
            raise ValueError("payload not an object")
    except Exception as ex:
        return log("unparsable payload (%s)" % ex)
    if d.get("stop_hook_active") or d.get("hook_event_name") == "SubagentStop":
        return
    try:
        ignore_tools = re.compile(os.environ.get("AIQA_STOP_GATE_IGNORE_TOOLS") or "(?!)")
    except re.error as ex:
        return log("invalid AIQA_STOP_GATE_IGNORE_TOOLS (%s)" % ex)
    m = d.get("last_assistant_message")
    if isinstance(m, str) and any(AUDIT_LINE.fullmatch(l.strip()) for l in m.splitlines()):
        return
    tp = d.get("transcript_path")
    if not isinstance(tp, str) or not os.path.isfile(tp):
        return log("no readable transcript")
    try:
        if os.path.getsize(tp) > 26214400:
            return log("transcript too large")
        with open(tp, encoding="utf-8", errors="replace") as f:
            lines = f.read().splitlines()
    except Exception as ex:
        return log("transcript unreadable (%s)" % ex)

    sid = d.get("session_id") if isinstance(d.get("session_id"), str) and d.get("session_id") else os.path.basename(tp)
    try:
        sdir = state_dir()
    except Exception as ex:
        return log("state dir unusable (%s)" % ex)
    sfile = os.path.join(sdir, re.sub(r"[^A-Za-z0-9_.-]", "_", sid))
    try:
        st = open(sfile).read().split()
        start = int(st[0])
    except Exception:
        st, start = [], 0
    try:
        last = float(st[1])
    except Exception:
        last = 0.0
    if start < 0 or start > len(lines):
        start = 0

    cwd = d.get("cwd") if isinstance(d.get("cwd"), str) else ""
    wrote = aiqa = False
    for line in lines[start:]:
        try:
            e = json.loads(line)
        except Exception:
            continue
        if not isinstance(e, dict) or e.get("type") != "assistant":
            continue
        c = (e.get("message") or {}).get("content")
        for b in (c if isinstance(c, list) else []):
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and any(AUDIT_LINE.fullmatch(l.strip()) for l in str(b.get("text", "")).splitlines()):
                wrote = aiqa = False
            elif b.get("type") == "tool_use":
                name = str(b.get("name"))
                inp = b.get("input")
                cmd = inp.get("command") if isinstance(inp, dict) else None
                cmd = cmd if isinstance(cmd, str) else ""
                if not ignore_tools.search(name) and ((name in WRITES or MCPW.match(name)) and not ignored_paths(inp, cwd) or GIT_COMMIT.search(cmd)):
                    wrote = True
                if is_mutating_aiqa(cmd):
                    aiqa = True
    if not wrote or aiqa:
        return

    try:
        gap = float(os.environ.get("AIQA_STOP_GATE_MIN_INTERVAL", "3600"))
    except ValueError:
        gap = 3600.0
    if time.time() - last < gap:
        return log("throttled, last block %ds ago" % (time.time() - last))

    try:
        # O_NOFOLLOW: a link that is left in the directory is never written through.
        fd = os.open(sfile, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "w") as f:
            f.write("%d\n%d" % (len(lines), time.time()))
    except Exception as ex:
        return log("state not saved (%s)" % ex)
    sdk = os.environ.get("CLAUDE_CODE_ENTRYPOINT", "").startswith(("sdk-", "t3-code"))
    reply = ("Start your reply with the audit line (\"aiqa audit: filed <ID>\" or \"aiqa audit: nothing to file\") on its own line, then repeat your previous final report verbatim below it: in SDK hosts your last message is the deliverable." if sdk else
             "Reply with exactly one line: \"aiqa audit: filed <ID>\" or \"aiqa audit: nothing to file\".")
    reason = ("Work-tracking intake audit before you finish -- see the Stop audit contract of the ai-qa-kanban skill (unfiled bugs/features/tests, papercuts, a refused aiqa write -> ## aiqa intents).\n"
              + reply)
    print(json.dumps({"decision": "block", "reason": reason}))

try:
    main()
except Exception as ex:
    log("unexpected error (%s)" % ex)
'
exit 0
