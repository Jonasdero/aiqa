import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runGitInit } from "../../src/commands/git";
import { runGit } from "../../src/core/git";
import { runVerify } from "../../src/commands/verify";
import { showTask, showTaskJson } from "../../src/commands/show";
import { createVerificationRun, listVerificationRuns, isVerificationRunStale, loadTask, taskHeadCommit } from "../../src/core/store";
import { execFileSync } from "node:child_process";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-verify-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("records a successful verification run with exit code 0", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify success path." });
  const run = runVerify(id, { cmd: "echo hello-world" });
  expect(run.id).toBe("VR-0001");
  expect(run.taskId).toBe(id);
  expect(run.exitCode).toBe(0);
  expect(run.output).toContain("hello-world");
  expect(run.command).toBe("echo hello-world");
  expect(typeof run.createdAt).toBe("string");
});

test("records a failing verification run with the real non-zero exit code", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify failure path." });
  const run = runVerify(id, { cmd: "exit 7" });
  expect(run.exitCode).toBe(7);
});

test("captures stderr output too and truncates very long output", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify captures stderr." });
  const run = runVerify(id, { cmd: "echo out-line; echo err-line 1>&2" });
  expect(run.output).toContain("out-line");
  expect(run.output).toContain("err-line");

  const long = runVerify(id, { cmd: "yes x | head -c 20000" });
  expect(long.output.length).toBeLessThan(20000);
  expect(long.output).toContain("truncated");
});

test("captures the current git commit hash when a git repo exists", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify captures commit hash." });
  runGitInit();
  const headHash = runGit(["rev-parse", "HEAD"]).trim();
  const run = runVerify(id, { cmd: "echo ok" });
  expect(run.commitHash).toBe(headHash);
  expect(run.commitHash.length).toBeGreaterThan(0);
});

test("records an empty commit hash when there is no git repo", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify with no git repo." });
  const run = runVerify(id, { cmd: "echo ok" });
  expect(run.commitHash).toBe("");
});

test("throws for a missing task", () => {
  expect(() => runVerify("QA-9999", { cmd: "echo hi" })).toThrow("Task not found: QA-9999");
});

test("throws when --cmd is empty", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify rejects empty cmd." });
  expect(() => runVerify(id, { cmd: "" })).toThrow("--cmd requires a non-empty value");
  expect(() => runVerify(id, { cmd: "   " })).toThrow("--cmd requires a non-empty value");
});

test("listVerificationRuns returns runs for a task in insertion order", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify list ordering." });
  runVerify(id, { cmd: "echo one" });
  runVerify(id, { cmd: "exit 1" });
  const runs = listVerificationRuns(id);
  expect(runs.length).toBe(2);
  expect(runs[0].id).toBe("VR-0001");
  expect(runs[1].id).toBe("VR-0002");
  expect(runs[1].exitCode).toBe(1);
});

test("aiqa show displays recorded verification runs", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify shows in show output." });
  runVerify(id, { cmd: "echo shown-in-output" });
  runVerify(id, { cmd: "exit 3" });

  const text = showTask(id);
  expect(text).toContain("## Verification Runs");
  expect(text).toContain("VR-0001");
  expect(text).toContain("exit=0");
  expect(text).toContain("VR-0002");
  expect(text).toContain("exit=3");
  expect(text).toContain("shown-in-output");

  const json = showTaskJson(id);
  expect(json.verificationRuns).toBeDefined();
  expect(json.verificationRuns?.length).toBe(2);
  expect(json.verificationRuns?.[0].command).toBe("echo shown-in-output");
});

test("aiqa show omits the Verification Runs section when there are none", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Verify with no runs yet." });
  const text = showTask(id);
  expect(text).not.toContain("## Verification Runs");
  const json = showTaskJson(id);
  expect(json.verificationRuns).toBeUndefined();
});

// Stale-evidence detection (QA-0056): a verification run recorded against a commit that is no
// longer the repo's current HEAD is flagged as stale; only a run recorded against the current
// HEAD itself is fresh. Staleness is deliberately defined as "commitHash !== currentHead", not
// pure git ancestry: an ordinary fast-forward commit landing on top of the recorded commit DOES
// make it stale (new code has landed since the evidence was produced), exactly the same as a
// rebase/amend/force-push that drops the recorded commit from the branch entirely. Both cases are
// "HEAD has moved past what this evidence covers".

test("isVerificationRunStale is false for a run recorded against the current HEAD", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Fresh evidence stays fresh." });
  runGitInit();
  const run = runVerify(id, { cmd: "echo fresh" });
  expect(isVerificationRunStale(run)).toBe(false);
});

test("isVerificationRunStale is false for a run recorded with no git repo present", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "No commit recorded, nothing to flag." });
  const run = runVerify(id, { cmd: "echo no-repo" });
  expect(run.commitHash).toBe("");
  expect(isVerificationRunStale(run)).toBe(false);
});

test("isVerificationRunStale becomes true after an ordinary fast-forward commit lands on top", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Fast-forward makes evidence stale." });
  runGitInit();
  const run = runVerify(id, { cmd: "echo still-good" });
  expect(isVerificationRunStale(run)).toBe(false);

  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "ordinary follow-up commit"]);

  expect(isVerificationRunStale(run)).toBe(true);
});

test("isVerificationRunStale becomes true once history is rewritten and the recorded commit is dropped", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Stale evidence gets flagged." });
  runGitInit();

  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "commit whose evidence will go stale"]);
  const run = runVerify(id, { cmd: "echo about-to-go-stale" });
  expect(isVerificationRunStale(run)).toBe(false);

  // Simulate a rebase/amend/force-push: history moves on from run.commitHash's *parent* instead of
  // from run.commitHash itself, so run.commitHash is dropped from the branch entirely.
  runGit(["reset", "--hard", "HEAD~1"]);
  fs.writeFileSync(path.join(tmpHome, "rewrite.txt"), "rewritten\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "diverging commit that supersedes it"]);

  expect(isVerificationRunStale(run)).toBe(true);
});

test("aiqa show flags a stale verification run with a WARNING line and marks it [STALE], leaving a fresh one unmarked", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Show surfaces staleness." });
  runGitInit();

  fs.writeFileSync(path.join(tmpHome, "extra.txt"), "more\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "commit whose evidence will go stale"]);
  const staleRun = runVerify(id, { cmd: "echo will-go-stale" });

  runGit(["reset", "--hard", "HEAD~1"]);
  fs.writeFileSync(path.join(tmpHome, "rewrite.txt"), "rewritten\n");
  runGit(["add", "-A"]);
  runGit(["commit", "-m", "diverging commit that supersedes it"]);

  const freshRun = runVerify(id, { cmd: "echo still-fresh" });

  const text = showTask(id);
  expect(text).toContain(`${staleRun.id}`);
  expect(text).toContain("[STALE]");
  expect(text).toContain("WARNING: stale evidence");
  expect(text).toContain(`${freshRun.id}`);

  const json = showTaskJson(id);
  const staleEntry = json.verificationRuns?.find((r) => r.id === staleRun.id);
  const freshEntry = json.verificationRuns?.find((r) => r.id === freshRun.id);
  expect(staleEntry?.stale).toBe(true);
  expect(freshEntry?.stale).toBe(false);
});

// QA-0056 regression (real CLI path, not direct library calls): `aiqa verify`'s own post-mutation
// audit commit (commitOrWarn, invoked from src/cli.ts right after runVerify) advances HEAD one
// commit past the hash `runVerify` captured before that commit existed. Calling runVerify/
// isVerificationRunStale directly (as every test above does) never exercises that interaction --
// there's no cli.ts, no commitOrWarn, nothing to advance HEAD out from under the recorded hash --
// which is exactly how a prior fix attempt at this went out the door with every verify run
// immediately (and wrongly) flagged stale the moment auto-commit was on. These two tests spawn the
// actual `bun src/cli.ts ...` entrypoint, the same one an operator would run, so this exact
// interaction bug is caught if it ever comes back.
test("aiqa show does NOT flag a run stale immediately after aiqa verify, with git auto-commit enabled", async () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Real CLI path: no false-positive staleness." });

  const initProc = Bun.spawn(["bun", "src/cli.ts", "git", "init"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  expect(await initProc.exited).toBe(0);

  const verifyProc = Bun.spawn(["bun", "src/cli.ts", "verify", id, "--cmd", "echo ok"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const verifyExit = await verifyProc.exited;
  const verifyStderr = await new Response(verifyProc.stderr).text();
  expect(verifyExit).toBe(0);
  expect(verifyStderr).toBe("");

  // The verify command's own bookkeeping commit must have landed (auto-commit is on) -- otherwise
  // this test isn't actually exercising the interaction it's meant to catch.
  const log = Bun.spawnSync(["git", "-C", tmpHome, "log", "--oneline"]).stdout.toString();
  expect(log.split("\n").filter((l) => l.trim()).length).toBeGreaterThan(1);

  const showProc = Bun.spawn(["bun", "src/cli.ts", "show", id], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  expect(await showProc.exited).toBe(0);
  const showOut = await new Response(showProc.stdout).text();
  expect(showOut).toContain("VR-0001");
  expect(showOut).not.toContain("[STALE]");
  expect(showOut).not.toContain("WARNING: stale evidence");

  // Now a genuinely later real commit lands (another aiqa mutation, well after `verify` already
  // returned) -- this SHOULD flag the run stale.
  const commentProc = Bun.spawn(["bun", "src/cli.ts", "comment", id, "a", "real", "follow-up", "commit"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  expect(await commentProc.exited).toBe(0);

  const showAfterProc = Bun.spawn(["bun", "src/cli.ts", "show", id], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  expect(await showAfterProc.exited).toBe(0);
  const showAfterOut = await new Response(showAfterProc.stdout).text();
  expect(showAfterOut).toContain("[STALE]");
  expect(showAfterOut).toContain("WARNING: stale evidence");
});

// PC-0645: evidence must be pinned to the PROJECT repo the task points at, and the freshness gate
// must compare against that same repo -- not the aiqa store repo.
function initProjectRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-verify-proj-"));
  const g = (args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" });
  g(["init", "-q"]);
  g(["config", "user.email", "t@example.com"]);
  g(["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g(["add", "."]);
  g(["commit", "-q", "-m", "init"]);
  return dir;
}

test("verify records the task's project repo HEAD, not the aiqa store HEAD", () => {
  const proj = initProjectRepo();
  try {
    const id = runNew("bug", { project: "photon", title: "Bug", description: "Pin to project repo.", repo: proj });
    runGitInit();
    const projHead = execFileSync("git", ["-C", proj, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const storeHead = runGit(["rev-parse", "HEAD"]).trim();
    expect(projHead).not.toBe(storeHead);
    const run = runVerify(id, { cmd: "echo ok" });
    expect(run.commitHash).toBe(projHead);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("freshness compares against the project repo: store commits do not stale a run, project commits do", () => {
  const proj = initProjectRepo();
  try {
    const id = runNew("bug", { project: "photon", title: "Bug", description: "Fresh vs project.", repo: proj });
    runGitInit();
    const run = runVerify(id, { cmd: "echo ok" });
    const data = loadTask(id).data;
    const head = () => taskHeadCommit(data);
    expect(isVerificationRunStale(run, head())).toBe(false);

    // a new commit in the aiqa STORE repo must not matter
    fs.writeFileSync(path.join(tmpHome, "extra.txt"), "x\n");
    runGit(["add", "-A"]);
    runGit(["commit", "-m", "store-only commit"]);
    expect(isVerificationRunStale(run, head())).toBe(false);

    // a new commit in the PROJECT repo makes it stale
    fs.writeFileSync(path.join(proj, "b.txt"), "two\n");
    execFileSync("git", ["-C", proj, "add", "."]);
    execFileSync("git", ["-C", proj, "commit", "-q", "-m", "more"]);
    expect(isVerificationRunStale(run, head())).toBe(true);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});

test("a task with no repo still falls back to the store HEAD for freshness", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "No repo fallback." });
  runGitInit();
  const run = runVerify(id, { cmd: "echo ok" });
  const data = loadTask(id).data;
  expect(taskHeadCommit(data)).toBe(run.commitHash);
});

// Runs recorded before verify was pinned to the project repo hold the STORE HEAD. On a repo-bound
// task they must stay comparable (against the store), not turn stale all at once.
test("legacy run carrying the store HEAD on a repo-bound task stays fresh; a project-commit run behind project HEAD is stale", () => {
  const proj = initProjectRepo();
  try {
    const id = runNew("bug", { project: "photon", title: "Bug", description: "Legacy hash.", repo: proj });
    runGitInit();
    const data = loadTask(id).data;
    const storeHead = runGit(["rev-parse", "HEAD"]).trim();
    const projHead = execFileSync("git", ["-C", proj, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    const legacy = createVerificationRun(id, { command: "x", exitCode: 0, output: "", commitHash: storeHead, created_at: new Date().toISOString() });
    const current = createVerificationRun(id, { command: "x", exitCode: 0, output: "", commitHash: projHead, created_at: new Date().toISOString() });
    expect(isVerificationRunStale(legacy, taskHeadCommit(data), data)).toBe(false);
    expect(isVerificationRunStale(current, taskHeadCommit(data), data)).toBe(false);

    // store moves on: the legacy run is now genuinely stale (like with like), project run unaffected
    fs.writeFileSync(path.join(tmpHome, "extra.txt"), "x\n");
    runGit(["add", "-A"]);
    runGit(["commit", "-m", "store moves"]);
    expect(isVerificationRunStale(legacy, taskHeadCommit(data), data)).toBe(true);
    expect(isVerificationRunStale(current, taskHeadCommit(data), data)).toBe(false);

    // project moves on: project run stale
    fs.writeFileSync(path.join(proj, "b.txt"), "two\n");
    execFileSync("git", ["-C", proj, "add", "."]);
    execFileSync("git", ["-C", proj, "commit", "-q", "-m", "more"]);
    expect(isVerificationRunStale(current, taskHeadCommit(data), data)).toBe(true);
  } finally {
    fs.rmSync(proj, { recursive: true, force: true });
  }
});
