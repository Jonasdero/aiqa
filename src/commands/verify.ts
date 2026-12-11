import { spawnSync } from "node:child_process";
import { createVerificationRun, loadTask, taskExists, requireTaskId, taskHeadCommit, type VerificationRunRecord } from "../core/store";
import type { TaskData } from "../core/task";
import { hasGitRepo, runGit } from "../core/git";
import { withMutationLock } from "../core/lock";
import { nowIso } from "../core/task";
import { redactString } from "../core/redact";

// Truncation cap for the stored output summary (chars, not bytes) -- large enough to keep a useful
// tail of a build/test log, small enough that a runaway command can't bloat aiqa.sqlite / the audit
// log unboundedly.
const MAX_OUTPUT_LENGTH = 4000;

export type ExecResult = { exitCode: number; output: string };

// `aiqa verify` intentionally executes a user-supplied shell command string -- that IS the feature
// ("run this build/test/lint command for real and record what happened"), unlike runGit
// (src/core/git.ts) or the clipboard reader (src/core/clipboard.ts), which both call
// execFileSync with a fixed, aiqa-controlled argv array and never interpret user input as shell
// syntax. Here the whole point is to let the caller pass an arbitrary command (with pipes,
// redirects, `&&`, env vars, etc.), so we cannot avoid a shell. What we DO keep from that pattern:
// we never build the shell string ourselves by concatenating untrusted fragments together -- the
// --cmd value is passed as a single, unmodified argv element to `/bin/sh -c`, exactly once. This
// matches aiqa's existing local-only, single-operator threat model (the same model that lets
// autoCommit/runGit run unsandboxed git commands): the person invoking the CLI already has full
// local shell access, so `aiqa verify --cmd "..."` does not cross a trust boundary that wasn't
// already crossed by having a terminal.
export function defaultExec(cmd: string): ExecResult {
  const result = spawnSync("/bin/sh", ["-c", cmd], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  const combined = stderr ? (stdout ? `${stdout}\n${stderr}` : stderr) : stdout;
  // spawnSync sets status=null (with `error` set) when the process couldn't even be spawned (e.g.
  // /bin/sh missing) or was killed by a signal; treat that as a non-zero, clearly-failed run rather
  // than silently recording exit code 0.
  if (result.status === null) {
    const reason = result.error ? result.error.message : result.signal ? `killed by signal ${result.signal}` : "unknown spawn failure";
    return { exitCode: 1, output: combined ? `${combined}\n${reason}` : reason };
  }
  return { exitCode: result.status, output: combined };
}

function truncateOutput(output: string): string {
  if (output.length <= MAX_OUTPUT_LENGTH) return output;
  return `${output.slice(0, MAX_OUTPUT_LENGTH)}\n... [truncated, ${output.length} total chars]`;
}

// With `task`, returns the HEAD of the task's project repo (store repo only when it has none), the
// same one the freshness gate compares against; without it, the aiqa store repo's HEAD.
export function currentCommitHash(task?: TaskData): string {
  if (task) return taskHeadCommit(task) ?? "";
  if (!hasGitRepo()) return "";
  try {
    return runGit(["rev-parse", "HEAD"]).trim();
  } catch {
    return "";
  }
}

// Runs `opts.cmd` for real (via `exec`, defaulting to a `/bin/sh -c` invocation -- see defaultExec
// above), then records the outcome as a verification_runs row: exit code, a truncated output
// summary, the current git commit hash, and a timestamp. This is additive evidence alongside the
// existing pass/fail Definition-of-Done gate -- it does not move the task's status.
export function runVerify(
  rawId: string,
  opts: { cmd: string },
  exec: (cmd: string) => ExecResult = defaultExec
): VerificationRunRecord {
  // Resolved through requireTaskId() up front -- this command doesn't route through
  // loadTask/updateTask, so it owns its own alias resolution (see link.ts's comment).
  const id = requireTaskId(rawId);
  if (!taskExists(id)) throw new Error(`Task not found: ${rawId}`);
  if (typeof opts.cmd !== "string" || opts.cmd.trim().length === 0) {
    throw new Error("--cmd requires a non-empty value");
  }

  const { exitCode, output } = exec(opts.cmd);
  const redactedCommand = redactString(opts.cmd);
  const redactedOutput = redactString(output);
  const commitHash = currentCommitHash(loadTask(id).data);
  const createdAt = nowIso();

  return withMutationLock(() =>
    createVerificationRun(id, {
      command: redactedCommand,
      exitCode,
      output: truncateOutput(redactedOutput),
      commitHash,
      created_at: createdAt,
      trusted: true,
    })
  );
}
