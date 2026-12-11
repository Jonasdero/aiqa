import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runNew } from "../src/commands/new";
import { runMove } from "../src/commands/move";
import { readTask, taskFilePath } from "../src/core/task";
import { loadTask } from "../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-cli-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("unknown command prints usage and exits 1", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "bogus"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(1);
  expect(stderr).toContain("Unknown command: bogus");
  expect(stderr).toContain("Commands:");
  expect(stderr).toContain("init");
  expect(stderr).toContain("comment");
  expect(stderr).toContain("attach");
  expect(stderr).toContain("next");
  expect(stderr).toContain("priority");
  expect(stderr).toContain("reorder");
  expect(stderr).toContain("db");
  expect(stderr).toContain("export");
  expect(stderr).toContain("import");
  expect(stderr).toContain("search");
  expect(stderr).toContain("stats");
  expect(stderr).toContain("serve");
});

test("no command prints usage and exits 1", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts"], { stdout: "pipe", stderr: "pipe" });
  const exitCode = await proc.exited;
  expect(exitCode).toBe(1);
});

test("does not warn when the running Bun version meets the tested floor", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "--help"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_FAKE_BUN_VERSION: "1.3.0" },
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).not.toContain("warning: aiqa is tested against Bun");
});

test("warns but does not fail when the running Bun version is below the tested floor", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "--help"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_FAKE_BUN_VERSION: "1.2.9" },
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toContain("warning: aiqa is tested against Bun >=1.3.0, but detected 1.2.9");
});

test("comment keeps all words after the id when passed unquoted", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Comment parsing bug",
    description: "CLI should keep all comment words.",
  });

  const proc = Bun.spawn(["bun", "src/cli.ts", "comment", id, "fixed", "the", "bug"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("fixed the bug");
});

test("pass --note with a value starting with -- fails loudly instead of silently recording an empty note", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Note ambiguity bug",
    description: "CLI should reject an ambiguous --note value.",
  });
  runMove(id, "ready_for_manual_test");

  const proc = Bun.spawn(["bun", "src/cli.ts", "pass", id, "--note", "--force flag was broken in the UI"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(1);
  expect(stderr).toContain("--note=<value>");

  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("ready_for_manual_test");
});

test("a mutating command still exits 0 and warns when the post-mutation git audit commit fails", async () => {
  const initProc = Bun.spawn(["bun", "src/cli.ts", "git", "init"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  await initProc.exited;

  const id = runNew("bug", {
    project: "photon",
    title: "Audit commit failure bug",
    description: "CLI should not fail the whole command when only the git audit commit fails.",
  });

  fs.rmSync(path.join(tmpHome, ".git", "index"), { force: true });
  fs.rmSync(path.join(tmpHome, ".git", "HEAD"), { force: true });

  const proc = Bun.spawn(["bun", "src/cli.ts", "comment", id, "left", "a", "note"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toContain("warning: saved, but the git audit commit failed");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("left a note");
});

test("criteria add appends a checklist item under Acceptance Criteria", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Criteria add bug",
    description: "CLI should add a criterion to a fresh task.",
  });

  const proc = Bun.spawn(["bun", "src/cli.ts", "criteria", "add", id, "search", "results", "load"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("- [ ] search results load");
});

test("testplan add appends a checklist item under Manual Test Plan", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Test plan add bug",
    description: "CLI should add a test plan step to a fresh task.",
  });

  const proc = Bun.spawn(["bun", "src/cli.ts", "testplan", "add", id, "open", "the", "search", "page"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("- [ ] open the search page");
});

test("--help with no command prints the full command list and exits 0", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "--help"], { stdout: "pipe", stderr: "pipe" });
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(exitCode).toBe(0);
  expect(stdout).toContain("Usage: aiqa <command>");
  expect(stdout).toContain("aiqa done <id>");
  expect(stdout).toContain("aiqa comment <id>");
});

test("--help after a command prints that command's usage line and exits 0", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "move", "--help"], { stdout: "pipe", stderr: "pipe" });
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(exitCode).toBe(0);
  // Phase 10 (commit 3): usage string gained "[--force]" alongside the new admin escape hatch.
  expect(stdout.trim()).toBe("Usage: aiqa move <id> <status> [--lease-token <t>] [--force]");
});

test("comment text containing the words --help does not trigger help output and is recorded as a comment", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Comment help word bug",
    description: "CLI should not intercept --help inside comment free text.",
  });

  const proc = Bun.spawn(
    ["bun", "src/cli.ts", "comment", id, "the", "--help", "flag", "is", "confusing"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("the --help flag is confusing");
});

test("git restore produces an audit commit (A5)", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Restore audit bug",
    description: "CLI should commit an audit entry after a successful git restore.",
  });

  const initProc = Bun.spawn(["bun", "src/cli.ts", "git", "init"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  await initProc.exited;

  const first = Bun.spawnSync(["git", "-C", tmpHome, "rev-parse", "HEAD"]).stdout.toString().trim();

  runMove(id, "ready_for_ai");
  const snapshotProc = Bun.spawn(["bun", "src/cli.ts", "git", "snapshot"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  await snapshotProc.exited;

  const restoreProc = Bun.spawn(["bun", "src/cli.ts", "git", "restore", id, "--from", first], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exitCode = await restoreProc.exited;
  expect(exitCode).toBe(0);

  const log = Bun.spawnSync(["git", "-C", tmpHome, "log", "--oneline"]).stdout.toString();
  expect(log).toContain("aiqa: git restore");
});

test("check --index with no value errors instead of silently toggling index 1 (A8)", async () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Check index bug",
    description: "CLI should reject a bare --index with no value.",
  });
  const bodyBefore = readTask(taskFilePath(id)).body;

  const proc = Bun.spawn(["bun", "src/cli.ts", "check", id, "--section", "acceptance", "--index"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });

  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(1);
  expect(stderr).toContain("--index requires a value");

  // Prove the failed CLI call did not mutate the task body at all (used to be sentinel-checked via
  // the now-removed `- [ ]` ghost placeholder; a direct before/after body comparison proves the
  // same thing without depending on that placeholder existing).
  const { body } = readTask(taskFilePath(id));
  expect(body).toBe(bodyBefore);
});

test("a missing required positional arg prints a clear usage error instead of an internal one", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "done"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exitCode = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(1);
  expect(stderr).toContain("Usage: aiqa done <id>");
});

test("git log with no id prints whole-repo history after git init", async () => {
  runNew("bug", {
    project: "photon",
    title: "Git log bug",
    description: "CLI should print whole-repo git log.",
  });

  const initProc = Bun.spawn(["bun", "src/cli.ts", "git", "init"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  await initProc.exited;

  const proc = Bun.spawn(["bun", "src/cli.ts", "git", "log"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(exitCode).toBe(0);
  expect(stdout.trim().length).toBeGreaterThan(0);
  expect(stdout).toMatch(/[0-9a-f]{7,}/);
});

test("git diff with a valid-shaped but nonexistent task id exits 0 with no diff output", async () => {
  const initProc = Bun.spawn(["bun", "src/cli.ts", "git", "init"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  await initProc.exited;

  const proc = Bun.spawn(["bun", "src/cli.ts", "git", "diff", "QA-9999"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exitCode = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(stdout.trim()).toBe("");
});

test("papercut list rejects an invalid --category and a non-positive --older-than", async () => {
  for (const args of [["--category", "nope"], ["--older-than", "0"], ["--older-than", "abc"]]) {
    const proc = Bun.spawn(["bun", "src/cli.ts", "papercut", "list", ...args], {
      stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome },
    });
    expect(await proc.exited).not.toBe(0);
    expect(await new Response(proc.stderr).text()).toMatch(/--category must be one of|--older-than must be a positive integer/);
  }
});

test("papercut add -> list --json -> promote round-trips through the real CLI", async () => {
  const addProc = Bun.spawn(
    ["bun", "src/cli.ts", "papercut", "add", "--category", "flaky-command", "--message", "aiqa list sometimes hangs", "--project", "aiqa"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );
  const addExit = await addProc.exited;
  const addStderr = await new Response(addProc.stderr).text();
  const addStdout = (await new Response(addProc.stdout).text()).trim();
  expect(addExit).toBe(0);
  expect(addStderr).toBe("");
  expect(addStdout).toBe("PC-0001");

  const listProc = Bun.spawn(["bun", "src/cli.ts", "papercut", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const listExit = await listProc.exited;
  const listStdout = await new Response(listProc.stdout).text();
  expect(listExit).toBe(0);
  const list = JSON.parse(listStdout);
  expect(list.length).toBe(1);
  expect(list[0].id).toBe("PC-0001");
  expect(list[0].status).toBe("open");

  const promoteProc = Bun.spawn(["bun", "src/cli.ts", "papercut", "promote", "PC-0001", "--type", "bug"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const promoteExit = await promoteProc.exited;
  const promoteStderr = await new Response(promoteProc.stderr).text();
  const newTaskId = (await new Response(promoteProc.stdout).text()).trim();
  expect(promoteExit).toBe(0);
  expect(promoteStderr).toBe("");

  const { data, body } = loadTask(newTaskId);
  expect(data.project).toBe("aiqa");
  expect(body).toContain("aiqa list sometimes hangs");
  expect(body).toContain("Promoted from papercut PC-0001.");
});

test("papercut add -> resolve round-trips through the real CLI", async () => {
  const addProc = Bun.spawn(
    ["bun", "src/cli.ts", "papercut", "add", "--category", "tool-failure", "--message", "resolve round-trip papercut", "--project", "aiqa"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );
  const addExit = await addProc.exited;
  const id = (await new Response(addProc.stdout).text()).trim();
  expect(addExit).toBe(0);
  expect(id).toBe("PC-0001");

  const resolveProc = Bun.spawn(
    ["bun", "src/cli.ts", "papercut", "resolve", id, "--reason", "fixed the flaky retry logic"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );
  const resolveExit = await resolveProc.exited;
  expect(resolveExit).toBe(0);

  const listProc = Bun.spawn(["bun", "src/cli.ts", "papercut", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const listStdout = await new Response(listProc.stdout).text();
  await listProc.exited;
  const list = JSON.parse(listStdout);
  const entry = list.find((p: { id: string }) => p.id === id);
  expect(entry.status).toBe("resolved");
  expect(entry.resolution).toBe("fixed the flaky retry logic");
});

test("papercut add -> ignore round-trips through the real CLI", async () => {
  const addProc = Bun.spawn(
    ["bun", "src/cli.ts", "papercut", "add", "--category", "tool-failure", "--message", "ignore round-trip papercut", "--project", "aiqa"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );
  const addExit = await addProc.exited;
  const id = (await new Response(addProc.stdout).text()).trim();
  expect(addExit).toBe(0);
  expect(id).toBe("PC-0001");

  const ignoreProc = Bun.spawn(
    ["bun", "src/cli.ts", "papercut", "ignore", id, "--reason", "not worth fixing right now"],
    { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } }
  );
  const ignoreExit = await ignoreProc.exited;
  expect(ignoreExit).toBe(0);

  const listProc = Bun.spawn(["bun", "src/cli.ts", "papercut", "list", "--json"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const listStdout = await new Response(listProc.stdout).text();
  await listProc.exited;
  const list = JSON.parse(listStdout);
  const entry = list.find((p: { id: string }) => p.id === id);
  expect(entry.status).toBe("ignored");
  expect(entry.resolution).toBe("not worth fixing right now");
});

test("papercut list --status bogus-value rejects invalid status through the real CLI", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "papercut", "list", "--status", "bogus-value"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exit = await proc.exited;
  const stderr = await new Response(proc.stderr).text();
  expect(exit).not.toBe(0);
  expect(stderr).toContain("--status must be one of");
});

test("papercut digest reports zero open papercuts through the real CLI", async () => {
  const proc = Bun.spawn(["bun", "src/cli.ts", "papercut", "digest"], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome },
  });
  const exit = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  expect(exit).toBe(0);
  expect(stdout).toContain("0 open papercuts");
});

async function aiqa(args: string[]) {
  const proc = Bun.spawn(["bun", "src/cli.ts", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } });
  const exitCode = await proc.exited;
  return { exitCode, stdout: await new Response(proc.stdout).text(), stderr: await new Response(proc.stderr).text() };
}

test("criteria add rejects a flag-like first token instead of writing it literally (PC-0477)", async () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Flag-like criterion." });
  const res = await aiqa(["criteria", "add", id, "--text", "x"]);
  expect(res.exitCode).not.toBe(0);
  expect(res.stderr).toContain("--text");
  expect(readTask(taskFilePath(id)).body).not.toContain("--text");
});

test("criteria add still accepts ordinary free text containing -- mid-sentence", async () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Free text ok." });
  const res = await aiqa(["criteria", "add", id, "works with the --force flag"]);
  expect(res.exitCode).toBe(0);
  expect(readTask(taskFilePath(id)).body).toContain("- [ ] works with the --force flag");
});

test("check usage says --index is 0-based (PC-0456)", async () => {
  const res = await aiqa(["check", "--help"]);
  expect(res.stdout).toContain("0-based");
});
