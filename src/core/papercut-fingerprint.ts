import crypto from "node:crypto";

// Deterministic, regex-only normalization -- no ML/fuzzy matching. Strips the parts of a
// command/error string that vary run-to-run (absolute paths, pids, timestamps, hashes, task ids,
// line:col positions, ports) while leaving the actual wording of the failure intact, so two
// occurrences of "the same" underlying friction collapse to one papercut instead of spawning a
// new row per varying path/pid/timestamp. Order matters: later patterns must not re-match a
// placeholder token an earlier pattern already inserted (e.g. ports run last, after line:col has
// already consumed every `:NNNN:NNNN`, so the only `:NNNN` left are genuine ports).
export function normalizeForFingerprint(text: string): string {
  return text
    // 1. temp paths (macOS TMPDIR under /private/var/folders, or /tmp)
    .replace(/\/(?:private\/var\/folders|tmp)\/[^\s"'()]+/gi, "<PATH>")
    // 2. absolute paths under /Users
    .replace(/\/Users\/[^\s"'()]+/g, "<PATH>")
    // 3. long hex strings (git shas / hashes)
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<HASH>")
    // 4. ISO-ish timestamps
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, "<TS>")
    // 5. task ids
    .replace(/\b(?:QA|PC)-\d+\b/g, "<TASK>")
    // 6. line:col pairs
    .replace(/:\d+:\d+\b/g, ":<LINE>:<COL>")
    // 7. "line N" / "col N" / "column N"
    .replace(/\bline\s+\d+\b/gi, "line <N>")
    .replace(/\bcol(?:umn)?\s+\d+\b/gi, "column <N>")
    // 8. pid
    .replace(/\bpid[\s:=]*\d+\b/gi, "pid <PID>")
    // 9. ports -- runs after line:col substitution, so remaining `:NNNN` are genuine ports
    .replace(/:\d{2,5}\b/g, ":<PORT>");
}

export function computePapercutFingerprint(input: { command?: string; message: string }): string {
  return crypto
    .createHash("sha256")
    .update(normalizeForFingerprint(input.command ?? "") + "" + normalizeForFingerprint(input.message), "utf8")
    .digest("hex")
    .slice(0, 16);
}
