// Thin `gh` CLI wrapper for the GitHub sync (src/core/github-sync.ts). The runner is injected so
// tests use a recording fake; user text always travels on stdin, never argv.
import { redactString } from "./redact";

export type GhResult = { code: number; stdout: string; stderr: string };
export type GhRunner = (args: string[], stdin?: string) => GhResult;

export class GhError extends Error {
  // `notStarted`: the process never started (binary missing), so nothing can have been applied.
  constructor(message: string, readonly status: number | null = null, readonly rateLimited = false, readonly notStarted = false) {
    super(message);
    this.name = "GhError";
  }
}

// Home paths name the local account; scrub them from anything that leaves the machine or gets logged.
export function scrubHomePaths(s: string): string {
  return s.replace(/\/(?:Users|home)\/[^/\s"']+/g, "~").replace(/[A-Za-z]:\\Users\\[^\\\s"']+/g, "~");
}

export function makeGhRunner(bin = "gh", writeTimeoutMs = 8000, readTimeoutMs = 20000): GhRunner {
  return (args, stdin) => {
    try {
      // A write that outlives its timeout may or may not have landed. Neither kind of call may wait forever.
      const write = isMutating(args);
      const r = Bun.spawnSync([bin, ...args], { stdin: stdin === undefined ? undefined : Buffer.from(stdin), timeout: write ? writeTimeoutMs : readTimeoutMs });
      if (r.exitedDueToTimeout) throw new GhError(write ? "gh timed out; the write may or may not have been applied" : "gh timed out", null, write);
      return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
    } catch (err) {
      if (err instanceof GhError) throw err;
      if ((err as NodeJS.ErrnoException).code === "ENOENT") throw new GhError("gh CLI not found; install it and run gh auth login", null, false, true);
      throw err;
    }
  };
}
export const defaultGhRunner = makeGhRunner();

const RATE_LIMIT = /rate limit|HTTP 429/i;
const SERVER_ERROR = /HTTP 5\d\d/;
const BACKOFF_MS = [2000, 8000, 30000];
const isMutating = (args: string[]) => /^(POST|PATCH|PUT|DELETE)$/.test(args[args.indexOf("-X") + 1] ?? "") || (args[0] === "label" && args[1] === "create");

export function createGhClient(runner: GhRunner, opts: { sleep?: (ms: number) => void } = {}) {
  const sleep = opts.sleep ?? ((ms: number) => Bun.sleepSync(ms));
  let paceOwed = false;
  // `inLock`: the caller holds a lock, so no backoff sleeps and no pacing sleep happen here (settle() pays the pacing later).
  function run(args: string[], stdin?: string, inLock = false): string {
    const mutating = isMutating(args);
    for (let retry = 0; ; retry++) {
      let r: GhResult;
      let thrown = false;
      try {
        r = runner(args, stdin);
      } catch (e) {
        // Only a genuine spawn failure (binary missing, known not started) is a plain failure. Any other error from the
        // runner on a write, whatever its message, is indeterminate.
        if (e instanceof GhError && e.notStarted) throw e;
        const msg = scrubHomePaths(redactString(e instanceof Error ? e.message : String(e)));
        // A write whose runner failed (any error, GhError included) is indeterminate: stop the run. A read is just retried.
        if (mutating) throw new GhError(e instanceof GhError ? e.message : `gh failed; the write status is unknown: ${msg}`, e instanceof GhError ? e.status : null, true);
        r = { code: 1, stdout: "", stderr: msg };
        thrown = true;
      }
      if (r.code === 0) {
        if (mutating && inLock) paceOwed = true;
        else if (mutating) sleep(1000); // GitHub asks for ~1s between writes
        return r.stdout;
      }
      // A write that failed without a clear 4xx rejection (5xx, timeout, network) may still have been applied,
      // so it is never retried: it stops the run (rateLimited doubles as "abort"), and the next run dedupes by
      // footer and comment marker. Only a 403/429 rate-limit rejection of a write may be retried.
      const server = SERVER_ERROR.test(r.stderr);
      const limited = RATE_LIMIT.test(r.stderr) && !(mutating && server);
      const retryable = mutating ? limited && /HTTP (403|429)/.test(r.stderr) : limited || server || thrown;
      if (!inLock && retryable && retry < BACKOFF_MS.length) {
        sleep(BACKOFF_MS[retry]);
        continue;
      }
      const rateLimited = RATE_LIMIT.test(r.stderr) || (!/HTTP 4\d\d/.test(r.stderr) && (mutating || server));
      const status = /HTTP (\d{3})/.exec(r.stderr)?.[1];
      throw new GhError(scrubHomePaths(redactString(r.stderr.trim())) || `gh exited with code ${r.code}`, status ? Number(status) : null, rateLimited);
    }
  }
  function lines<T>(args: string[]): T[] {
    return run(args).split("\n").filter((l) => l.trim() !== "").map((l) => {
      try {
        return JSON.parse(l) as T;
      } catch {
        throw new GhError("gh returned a line that is not JSON");
      }
    });
  }
  const settle = () => {
    if (paceOwed) sleep(1000);
    paceOwed = false;
  };
  return { run, lines, settle };
}
export type GhClient = ReturnType<typeof createGhClient>;
