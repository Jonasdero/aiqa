#!/usr/bin/env bash
# Plain-bash test harness for hooks/aiqa-stop-gate.sh. No framework.
# Pipes payloads at the hook, asserts exit code + stdout shape.
# Run: hooks/test-aiqa-stop-gate.sh (needs bash and python3)
set -u
# agent shells export sdk-cli; it would skew cases. Each case sets its variables explicitly.
unset CLAUDE_CODE_ENTRYPOINT AIQA_STOP_GATE_IGNORE_PATHS AIQA_STOP_GATE_IGNORE_TOOLS

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GATE="$DIR/aiqa-stop-gate.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0

ok()   { pass=$((pass + 1)); echo "ok   - $1"; }
bad()  { fail=$((fail + 1)); echo "FAIL - $1"; }

# run <name> <stdin-payload> <expect-block:0|1> [expect-empty-output:0|1]
run() {
  local name="$1" payload="$2" expect_block="$3" expect_empty="${4:-0}"
  local out rc
  out="$(printf '%s' "$payload" | "$GATE" 2>/dev/null)"
  rc=$?
  if [ "$rc" != 0 ]; then
    bad "$name (exit $rc, want 0)"
    return
  fi
  if [ "$expect_empty" = 1 ]; then
    if [ -n "$out" ]; then
      bad "$name (expected no output, got: ${out:0:120})"
    else
      ok "$name"
    fi
    return
  fi
  if [ "$expect_block" = 1 ]; then
    if printf '%s' "$out" | grep -qE '"decision":[[:space:]]*"block"'; then
      ok "$name"
    else
      bad "$name (expected a block decision, got: ${out:0:200})"
    fi
  else
    if [ -z "$out" ] || ! printf '%s' "$out" | grep -qE '"decision":[[:space:]]*"block"'; then
      ok "$name"
    else
      bad "$name (expected no block, got: ${out:0:200})"
    fi
  fi
}

# --- fixtures -----------------------------------------------------------
# Gate rule: block only if a file-changing tool ran since the last
# audit point AND no `aiqa ` command ran. Everything else, incl. any parse
# failure, is allowed. State lives in $TMPDIR/aiqa-stop-gate/<session_id>.
export TMPDIR="$TMP"
# Throttle off for the rule cases below; the throttle cases set it explicitly.
export AIQA_STOP_GATE_MIN_INTERVAL=0

U_PROMPT='{"type":"user","message":{"role":"user","content":"do the thing"}}'
A_EDIT='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Edit","input":{}}]}}'
A_WRITE='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t2","name":"Write","input":{}}]}}'
A_READ='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t3","name":"Read","input":{}}]}}'
A_COMMIT='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t4","name":"Bash","input":{"command":"git commit -m x"}}]}}'
A_LS='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t5","name":"Bash","input":{"command":"ls -la"}}]}}'
A_AIQA='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t6","name":"Bash","input":{"command":"aiqa new bug --title x"}}]}}'
A_PATCH='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t7","name":"mcp__lean-ctx__ctx_patch","input":{}}]}}'
A_MCPREAD='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t8","name":"mcp__lean-ctx__ctx_read","input":{}}]}}'
A_AUDIT='{"type":"assistant","message":{"content":[{"type":"text","text":"aiqa audit: nothing to file"}]}}'
A_TEXT='{"type":"assistant","message":{"content":[{"type":"text","text":"report"}]}}'
BLOB='{"type":"api-request-blob","body":"{\"content\":[{\"type\":\"tool_use\",\"name\":\"Edit\"}]}"}'

mk() { local f="$TMP/$1.jsonl"; shift; printf '%s\n' "$@" >"$f"; echo "$f"; }
# pl <name> [extra-json-fields]: payload with unique session id per case
pl() { printf '{"session_id":"s-%s","transcript_path":"%s/%s.jsonl"%s}' "$1" "$TMP" "$1" "${2:+,$2}"; }

fresh() { rm -f "$TMP/aiqa-stop-gate/s-$1"; }

# --- cases ----------------------------------------------------------------

mk noedit "$U_PROMPT" "$A_READ" "$A_LS" "$A_MCPREAD" "$A_TEXT" >/dev/null
run "no file change -> allow" "$(pl noedit)" 0 1

mk edit "$U_PROMPT" "$A_READ" "$A_EDIT" "$A_TEXT" >/dev/null
out="$(printf '%s' "$(pl edit)" | "$GATE" 2>/dev/null)"
if printf '%s' "$out" | grep -qE '"decision":[[:space:]]*"block"'; then
  ok "edit without aiqa -> blocks"
  grep -q 'aiqa audit: filed <ID>' <<<"$out" && grep -q 'aiqa audit: nothing to file' <<<"$out" \
    && ok "block reason keeps the one-line reply contract" || bad "block reason lost reply contract"
else
  bad "edit without aiqa did not block: ${out:0:200}"
fi

mk editaiqa "$U_PROMPT" "$A_EDIT" "$A_AIQA" "$A_TEXT" >/dev/null
run "edit then aiqa command -> allow" "$(pl editaiqa)" 0 1

mk aiqafirst "$U_PROMPT" "$A_AIQA" "$A_WRITE" "$A_TEXT" >/dev/null
run "aiqa command anywhere since audit point -> allow" "$(pl aiqafirst)" 0 1

mk active "$U_PROMPT" "$A_EDIT" "$A_TEXT" >/dev/null
run "stop_hook_active:true -> allow (loop guard)" "$(pl active '"stop_hook_active":true')" 0 1

fresh edit
run "SubagentStop event -> allow" "$(pl edit '"hook_event_name":"SubagentStop"')" 0 1

mk commit "$U_PROMPT" "$A_COMMIT" "$A_TEXT" >/dev/null
run "Bash git commit counts as change -> blocks" "$(pl commit)" 1

mk lsonly "$U_PROMPT" "$A_LS" "$A_TEXT" >/dev/null
run "Bash without commit/aiqa is not a change -> allow" "$(pl lsonly)" 0 1

mk patch "$U_PROMPT" "$A_PATCH" "$A_TEXT" >/dev/null
run "mcp ctx_patch counts as change -> blocks" "$(pl patch)" 1

mk blob "$U_PROMPT" "$A_READ" "$BLOB" "$A_TEXT" >/dev/null
run "api-request-blob replaying Edit -> allow" "$(pl blob)" 0 1

# AIQA_STOP_GATE_IGNORE_PATHS: writes below an ignored path (a notes vault) are not tracked work
V='/home/alice/notes-vault/my notes'
mk vaultoff "$U_PROMPT" "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v0\",\"name\":\"Edit\",\"input\":{\"file_path\":\"$V/a.md\"}}]}}" "$A_TEXT" >/dev/null
run "vault note without the variable -> blocks" "$(pl vaultoff)" 1
export AIQA_STOP_GATE_IGNORE_PATHS='/other-notes/:/notes-vault/'
A_VEDIT="{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v1\",\"name\":\"Edit\",\"input\":{\"file_path\":\"$V/projects/a/index.md\"}}]}}"
A_VPATCH="{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v2\",\"name\":\"mcp__lean-ctx__ctx_patch\",\"input\":{\"path\":\"projects/a/index.md\"}}]}}"
A_REDIT='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"r1","name":"Edit","input":{"file_path":"/repo/src/app.ts"}}]}}'
mk vault "$U_PROMPT" "$A_VEDIT" "$A_TEXT" >/dev/null
run "edit of a vault note -> allow" "$(pl vault)" 0 1
mk vaultrel "$U_PROMPT" "$A_VPATCH" "$A_TEXT" >/dev/null
run "relative patch with cwd in the vault -> allow" "$(pl vaultrel "\"cwd\":\"$V\"")" 0 1
mk vaultrepo "$U_PROMPT" "$A_VEDIT" "$A_REDIT" "$A_TEXT" >/dev/null
run "vault note plus repo edit -> blocks" "$(pl vaultrepo)" 1
mk repoabs "$U_PROMPT" "$A_REDIT" "$A_TEXT" >/dev/null
run "absolute repo edit with cwd in the vault -> blocks" "$(pl repoabs "\"cwd\":\"$V\"")" 1
A_VUP='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"v3","name":"Edit","input":{"file_path":"../../../../../../Shared/repo/a.py"}}]}}'
mk vaultup "$U_PROMPT" "$A_VUP" "$A_TEXT" >/dev/null
run "relative path that leaves the vault -> blocks" "$(pl vaultup "\"cwd\":\"$V\"")" 1
mk vaultcommit "$U_PROMPT" "$A_VEDIT" "$A_COMMIT" "$A_TEXT" >/dev/null
run "git commit with cwd in the vault -> blocks" "$(pl vaultcommit "\"cwd\":\"$V\"")" 1
mk relnocwd "$U_PROMPT" "$A_VPATCH" "$A_TEXT" >/dev/null
run "relative path without cwd -> blocks" "$(pl relnocwd)" 1
A_VNB="{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v4\",\"name\":\"NotebookEdit\",\"input\":{\"notebook_path\":\"$V/n.ipynb\"}}]}}"
mk vaultnb "$U_PROMPT" "$A_VNB" "$A_TEXT" >/dev/null
run "NotebookEdit in the vault -> allow" "$(pl vaultnb)" 0 1
A_VOPS="{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v5\",\"name\":\"mcp__lean-ctx__ctx_patch\",\"input\":{\"ops\":[{\"path\":\"$V/a.md\"},{\"path\":\"$V/b.md\"}]}}]}}"
mk vaultops "$U_PROMPT" "$A_VOPS" "$A_TEXT" >/dev/null
run "ctx_patch ops all in the vault -> allow" "$(pl vaultops)" 0 1
A_MOPS="{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"v6\",\"name\":\"mcp__lean-ctx__ctx_patch\",\"input\":{\"ops\":[{\"path\":\"$V/a.md\"},{\"path\":\"/repo/b.ts\"}]}}]}}"
mk mixops "$U_PROMPT" "$A_MOPS" "$A_TEXT" >/dev/null
run "ctx_patch ops with one repo path -> blocks" "$(pl mixops)" 1
unset AIQA_STOP_GATE_IGNORE_PATHS
mk vaultunset "$U_PROMPT" "$A_VEDIT" "$A_TEXT" >/dev/null
run "vault note after the variable is unset -> blocks" "$(pl vaultunset)" 1

# AIQA_STOP_GATE_IGNORE_TOOLS: a tool whose name matches never counts as a write
A_NOTES='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"v7","name":"mcp__notes__write_note","input":{"path":"journal/x.md"}}]}}'
mk notes "$U_PROMPT" "$A_NOTES" "$A_TEXT" >/dev/null
run "notes MCP write without the variable -> blocks" "$(pl notes)" 1
fresh notes
out="$(printf '%s' "$(pl notes)" | AIQA_STOP_GATE_IGNORE_TOOLS='^mcp__notes__' "$GATE" 2>/dev/null)"
[ -z "$out" ] && ok "notes MCP write with a matching expression -> allow" || bad "ignored tool blocked (${out:0:120})"
fresh patch
out="$(printf '%s' "$(pl patch)" | AIQA_STOP_GATE_IGNORE_TOOLS='^mcp__notes__' "$GATE" 2>/dev/null)"
grep -q '"decision"' <<<"$out" && ok "other MCP write with the expression set -> blocks" || bad "expression ignored a tool it does not match"
fresh commit
out="$(printf '%s' "$(pl commit)" | AIQA_STOP_GATE_IGNORE_TOOLS='^Bash$' "$GATE" 2>/dev/null)"; rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && ok "git commit by an ignored tool -> allow" || bad "ignored tool with git commit blocked (${out:0:120})"
fresh notes
out="$(printf '%s' "$(pl notes)" | AIQA_STOP_GATE_IGNORE_TOOLS='([' "$GATE" 2>"$TMP/re.err")"
[ -z "$out" ] && grep -q 'invalid AIQA_STOP_GATE_IGNORE_TOOLS' "$TMP/re.err" && ok "invalid expression -> fail open with one stderr line" || bad "invalid expression (${out:0:120})"


# fail open
run "malformed payload -> allow" 'not json at all {{{' 0 1
run "empty stdin -> allow" '' 0 1
run "no transcript_path -> allow" '{"session_id":"s-nopath"}' 0 1
run "missing transcript file -> allow" "{\"session_id\":\"s-gone\",\"transcript_path\":\"$TMP/does-not-exist.jsonl\"}" 0 1
printf '\x00\x01\xff\xfe' | "$GATE" >"$TMP/bin.out" 2>/dev/null; rc=$?
[ "$rc" = 0 ] && [ ! -s "$TMP/bin.out" ] && ok "binary stdin -> allow" || bad "binary stdin (exit $rc)"
printf '{"type":"assistant"\n\x00\xff garbage\n' >"$TMP/garbage.jsonl"
run "malformed transcript -> allow" "$(pl garbage)" 0 1
mk badline "$U_PROMPT" "not json {{{" "$A_EDIT" >/dev/null
run "unparsable line skipped, edit still counted -> blocks" "$(pl badline)" 1

# audit-point marker: second stop in same session after a block
mk marker "$U_PROMPT" "$A_EDIT" "$A_TEXT" >/dev/null
run "marker: first stop blocks" "$(pl marker)" 1
run "marker: second stop, nothing new since block -> allow" "$(pl marker)" 0 1
printf '%s\n' "$A_AUDIT" "$A_READ" >>"$TMP/marker.jsonl"
run "marker: audit reply + read only -> allow" "$(pl marker)" 0 1
printf '%s\n' "$A_WRITE" "$A_TEXT" >>"$TMP/marker.jsonl"
run "marker: new edit after audit point -> blocks again" "$(pl marker)" 1

mk auditreset "$U_PROMPT" "$A_EDIT" "$A_AUDIT" "$A_READ" >/dev/null
run "assistant 'aiqa audit:' text resets earlier edit -> allow" "$(pl auditreset)" 0 1

# prose discussing the audit contract must NOT reset an earlier edit
A_AUDIT_PROSE='{"type":"assistant","message":{"content":[{"type":"text","text":"Explaining how aiqa audit: nothing to file works in prose."}]}}'
mk auditprose "$U_PROMPT" "$A_EDIT" "$A_AUDIT_PROSE" "$A_READ" >/dev/null
run "prose mentioning 'aiqa audit:' does not reset edit -> blocks" "$(pl auditprose)" 1

# read-only aiqa queries, quoted text, and --help do not count; mutating aiqa commands do
A_AIQA_LIST='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"command":"aiqa list --project foo"}}]}}'
A_AIQA_SHOW='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t10","name":"Bash","input":{"command":"aiqa show QA-1"}}]}}'
A_AIQA_PCLIST='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t11a","name":"Bash","input":{"command":"aiqa papercut list --project p"}}]}}'
A_AIQA_RG='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t11b","name":"Bash","input":{"command":"rg \"aiqa new\" scripts/"}}]}}'
A_AIQA_HELP='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t11c","name":"Bash","input":{"command":"aiqa new --help"}}]}}'
A_AIQA_PC='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t11","name":"Bash","input":{"command":"aiqa papercut add --category c --project p --message m"}}]}}'
A_AIQA_PASS='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t12","name":"Bash","input":{"command":"aiqa pass QA-1 --note ok"}}]}}'
A_AIQA_ATTACH='{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t13","name":"Bash","input":{"command":"aiqa attach QA-1"}}]}}'
mk aiqalist "$U_PROMPT" "$A_EDIT" "$A_AIQA_LIST" "$A_TEXT" >/dev/null
run "read-only aiqa list does not suppress audit -> blocks" "$(pl aiqalist)" 1
mk aiqashow "$U_PROMPT" "$A_EDIT" "$A_AIQA_SHOW" "$A_TEXT" >/dev/null
run "read-only aiqa show does not suppress audit -> blocks" "$(pl aiqashow)" 1
mk aiqapclist "$U_PROMPT" "$A_EDIT" "$A_AIQA_PCLIST" "$A_TEXT" >/dev/null
run "read-only aiqa papercut list does not suppress audit -> blocks" "$(pl aiqapclist)" 1
mk aiqarg "$U_PROMPT" "$A_EDIT" "$A_AIQA_RG" "$A_TEXT" >/dev/null
run "rg mentioning 'aiqa new' does not suppress audit -> blocks" "$(pl aiqarg)" 1
mk aiqahelp "$U_PROMPT" "$A_EDIT" "$A_AIQA_HELP" "$A_TEXT" >/dev/null
run "aiqa new --help does not suppress audit -> blocks" "$(pl aiqahelp)" 1
mk aiqapc "$U_PROMPT" "$A_EDIT" "$A_AIQA_PC" "$A_TEXT" >/dev/null
run "mutating aiqa papercut add satisfies audit -> allow" "$(pl aiqapc)" 0 1
mk aiqapass "$U_PROMPT" "$A_EDIT" "$A_AIQA_PASS" "$A_TEXT" >/dev/null
run "mutating aiqa pass satisfies audit -> allow" "$(pl aiqapass)" 0 1
mk aiqaattach "$U_PROMPT" "$A_EDIT" "$A_AIQA_ATTACH" "$A_TEXT" >/dev/null
run "mutating aiqa attach satisfies audit -> allow" "$(pl aiqaattach)" 0 1
for c in 'mv QA-1 --project p' 'delete QA-1 --yes' 'depends add QA-1 --on QA-2' 'link add QA-1 --system s --relation r --external-id 1' 'review submit QA-1 --verdict approved' 'policy set QA-1 --enforce-scope' 'scope set QA-1 --files a' 'zone set QA-1 --zone local'; do
  n="aiqa-$(printf '%s' "$c" | tr -c 'a-z' '_')"
  mk "$n" "$U_PROMPT" "$A_EDIT" "{\"type\":\"assistant\",\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"m1\",\"name\":\"Bash\",\"input\":{\"command\":\"aiqa $c\"}}]}}" "$A_TEXT" >/dev/null
  run "mutating aiqa ${c%% *} satisfies audit -> allow" "$(pl "$n")" 0 1
done
mk aiqalinklist "$U_PROMPT" "$A_EDIT" '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"m2","name":"Bash","input":{"command":"aiqa link list QA-1 --json"}}]}}' "$A_TEXT" >/dev/null
run "read-only aiqa link list does not suppress audit -> blocks" "$(pl aiqalinklist)" 1

# unwritable state dir AND unwritable state file must fail open
: >"$TMP/not-a-dir"
out="$(printf '%s' "$(pl edit)" | TMPDIR="$TMP/not-a-dir" "$GATE" 2>/dev/null)"
rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && ok "unwritable state dir -> fail open (no block)" \
  || bad "unwritable state dir blocked or errored (rc=$rc out=${out:0:120})"
mkdir -p "$TMP/sfile-dir/aiqa-stop-gate/s-edit"
out="$(printf '%s' "$(pl edit)" | TMPDIR="$TMP/sfile-dir" "$GATE" 2>/dev/null)"
rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && ok "unwritable state file (dir collision) -> fail open (no block)" \
  || bad "unwritable state file blocked or errored (rc=$rc out=${out:0:120})"

# a state directory that another user could write to is not used: the state write would follow a link
mkdir -p "$TMP/linked/real" "$TMP/open/aiqa-stop-gate"
ln -s "$TMP/linked/real" "$TMP/linked/aiqa-stop-gate"
ln -s "$TMP/victim" "$TMP/linked/real/s-edit"
out="$(printf '%s' "$(pl edit)" | TMPDIR="$TMP/linked" "$GATE" 2>"$TMP/sd.err")"; rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && [ ! -e "$TMP/victim" ] && grep -q 'state dir unusable' "$TMP/sd.err" && ok "state dir is a symbolic link -> fail open, nothing written" \
  || bad "linked state dir used (out=${out:0:120})"
chmod 777 "$TMP/open/aiqa-stop-gate"
out="$(printf '%s' "$(pl edit)" | TMPDIR="$TMP/open" "$GATE" 2>"$TMP/sd.err")"; rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && [ -z "$(ls -A "$TMP/open/aiqa-stop-gate")" ] && grep -q 'state dir unusable' "$TMP/sd.err" && ok "state dir writable for others -> fail open, nothing written" \
  || bad "open state dir used (out=${out:0:120})"
mkdir -p "$TMP/inner/aiqa-stop-gate"
ln -s "$TMP/victim2" "$TMP/inner/aiqa-stop-gate/s-edit"
out="$(printf '%s' "$(pl edit)" | TMPDIR="$TMP/inner" "$GATE" 2>/dev/null)"; rc=$?
[ "$rc" = 0 ] && [ -z "$out" ] && [ ! -e "$TMP/victim2" ] && ok "state file is a symbolic link -> fail open, nothing written" \
  || bad "linked state file used (out=${out:0:120})"

# time throttle: one block per session per window
export AIQA_STOP_GATE_MIN_INTERVAL=3600
mk thr "$U_PROMPT" "$A_EDIT" "$A_TEXT" >/dev/null
run "throttle: first qualifying stop blocks" "$(pl thr)" 1
printf '%s\n' "$A_WRITE" "$A_TEXT" >>"$TMP/thr.jsonl"
run "throttle: second qualifying stop inside window -> allow" "$(pl thr)" 0 1
printf '%s\n' "$(sed -n 1p "$TMP/aiqa-stop-gate/s-thr")" "$(( $(date +%s) - 4000 ))" >"$TMP/aiqa-stop-gate/s-thr"
run "throttle: qualifying stop after window blocks again" "$(pl thr)" 1
export AIQA_STOP_GATE_MIN_INTERVAL=0

# last_assistant_message already carries the audit line
fresh edit
run "last message audit line -> allow" "$(pl edit '"last_assistant_message":"Report\n  aiqa audit: filed QA-1234  \nDone"')" 0 1
fresh edit
run "last message 'nothing to file' -> allow" "$(pl edit '"last_assistant_message":"aiqa audit: nothing to file"')" 0 1
fresh edit
run "literal <ID> placeholder in last message -> blocks" "$(pl edit '"last_assistant_message":"aiqa audit: filed <ID>"')" 1

# SDK hosts (incl. T3 Code): audit line first, then the report; no contradictory "exactly one line"
for e in sdk-cli sdk-ts t3-code; do
  fresh edit
  out="$(printf '%s' "$(pl edit)" | CLAUDE_CODE_ENTRYPOINT=$e "$GATE" 2>/dev/null)"
  grep -q 'repeat your previous final report verbatim' <<<"$out" && ! grep -q 'exactly one line' <<<"$out" \
    && ok "$e -> repeat-report text, no 'exactly one line'" || bad "$e reason (${out:0:300})"
done
# non-SDK entrypoints keep the one-line contract
for e in cli claude-vscode claude-desktop unset sdkfoo; do
  fresh edit
  if [ "$e" = unset ]; then out="$(printf '%s' "$(pl edit)" | env -u CLAUDE_CODE_ENTRYPOINT "$GATE" 2>/dev/null)"
  else out="$(printf '%s' "$(pl edit)" | CLAUDE_CODE_ENTRYPOINT=$e "$GATE" 2>/dev/null)"; fi
  grep -q 'repeat your previous' <<<"$out" && ! grep -q 'exactly one line' <<<"$out" && bad "$e reason must not carry repeat-report text" \
    || { grep -q 'exactly one line' <<<"$out" && ok "$e -> one-line contract, no repeat text" || bad "$e reason lost one-line contract (${out:0:300})"; }
done

echo
echo "passed: $pass, failed: $fail"
[ "$fail" -eq 0 ]
