import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { runProjectSet } from "../src/commands/project";
import { writeConfig } from "../src/core/config";
import { runRemoteCommand, type RemoteFetch } from "../src/core/remote";

const taskData = {
  id: "QA-0001",
  type: "bug",
  project: "aiqa",
  status: "backlog",
  risk: "medium",
  priority: 100,
  repo: "",
  branch: "",
  commit: "",
  pr: "",
  linear_id: "",
  github_issue: "",
  regression_required: "false",
  created_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  parent_id: null,
  role: "task",
  version: 1,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function remoteOptions(fetchImpl: RemoteFetch, output: { stdout?: (line: string) => void; stderr?: (line: string) => void } = {}) {
  return {
    env: { AIQA_URL: "https://aiqa.example", AIQA_TOKEN: "auth-secret", AIQA_LEASE_TOKEN: "lease-secret" },
    fetchImpl,
    output,
  };
}

async function runCli(args: readonly string[], home: string, env: Record<string, string> = {}) {
  const proc = Bun.spawn(["bun", "src/cli.ts", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: home, ...env },
  });
  return {
    exitCode: await proc.exited,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

afterEach(() => {
  delete process.env.AIQA_HOME;
});

test("local project list dispatch returns profile and task project names as JSON", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-wave3-project-"));
  process.env.AIQA_HOME = home;
  runProjectSet("profile-project", { repo: "/tmp/profile-project" });

  const result = await runCli(["project", "list", "--json"], home);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toBe("");
  expect(JSON.parse(result.stdout)).toEqual(["profile-project"]);
  fs.rmSync(home, { recursive: true, force: true });
});

test("remote list preserves optional child progress and blocked fields supplied by v1", async () => {
  const output: string[] = [];
  const fetchImpl: RemoteFetch = async () => jsonResponse({
    tasks: [{ data: taskData, title: "Remote task", childProgress: { done: 1, total: 2 }, blocked: true }],
    nextCursor: null,
  });

  await runRemoteCommand("list", ["--json"], remoteOptions(fetchImpl, { stdout: (line) => output.push(line) }));

  expect(JSON.parse(output[0] ?? "null")).toEqual([{
    ...taskData,
    title: "Remote task",
    childProgress: { done: 1, total: 2 },
    blocked: true,
  }]);
});

test("remote show omits detail fields with no v1 endpoint instead of fabricating them", async () => {
  const output: string[] = [];
  const fetchImpl: RemoteFetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/reviews")) return jsonResponse({ reviews: [] });
    return jsonResponse({ task: { data: taskData, body: "# Remote task\n", title: "Remote task" } });
  };

  await runRemoteCommand("show", ["QA-0001", "--json"], remoteOptions(fetchImpl, { stdout: (line) => output.push(line) }));

  const result = JSON.parse(output[0] ?? "null");
  expect(result).toEqual({ data: taskData, body: "# Remote task\n" });
  for (const field of ["dependsOn", "blocks", "related", "verificationRuns", "scopeCheck", "attempts"]) {
    expect(result).not.toHaveProperty(field);
  }
});

test("remote principal token list fails with an explicit unsupported error because v1 has no read route", async () => {
  let requests = 0;
  const fetchImpl: RemoteFetch = async () => {
    requests++;
    return jsonResponse({});
  };

  await expect(
    runRemoteCommand("principal", ["token", "list", "PRIN-0001"], remoteOptions(fetchImpl))
  ).rejects.toThrow("principal token list is not supported in remote mode");
  expect(requests).toBe(0);
});

test.each([
  [["move", "QA-0001", "ready_for_ai", "--lease-token", "argv-secret"], "lease token command-line flags are not supported; use AIQA_LEASE_TOKEN."],
  [["lease", "heartbeat", "LEASE-0001", "--token", "argv-secret"], "lease token command-line flags are not supported; use AIQA_LEASE_TOKEN."],
] as const)("local argv lease credentials are rejected before command execution", async (args, message) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-wave3-argv-"));
  const result = await runCli(args, home, { AIQA_LEASE_TOKEN: "env-secret" });
  expect(result.exitCode).toBe(1);
  expect(result.stderr).toContain(message);
  expect(result.stderr).not.toContain("Task not found");
  expect(result.stderr).not.toContain("Lease not found");
  fs.rmSync(home, { recursive: true, force: true });
});

test("remote argv lease credentials use the same explicit environment-variable error", async () => {
  await expect(
    runRemoteCommand("lease", ["heartbeat", "LEASE-0001", "--token", "argv-secret"], remoteOptions(async () => jsonResponse({})))
  ).rejects.toThrow("lease token command-line flags are not supported; use AIQA_LEASE_TOKEN.");
});

test("git hook stderr is redacted in the CLI audit commit warning", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-wave3-git-"));
  process.env.AIQA_HOME = home;
  execFileSync("git", ["-C", home, "init"], { stdio: "ignore" });
  execFileSync("git", ["-C", home, "config", "user.email", "aiqa@local"]);
  execFileSync("git", ["-C", home, "config", "user.name", "aiqa"]);
  writeConfig({ git: { enabled: true, auto_commit: true } });
  const hookPath = path.join(home, ".git", "hooks", "pre-commit");
  fs.writeFileSync(hookPath, "#!/bin/sh\necho 'AIQA_TOKEN=aiqa_pat_hook-secret-123456' >&2\nexit 1\n");
  fs.chmodSync(hookPath, 0o755);

  const result = await runCli(["new", "bug", "--project", "aiqa", "--title", "Hook", "--description", "Hook"], home);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain("git audit commit failed");
  expect(result.stderr).toContain("[REDACTED]");
  expect(result.stderr).not.toContain("aiqa_pat_hook-secret-123456");
  fs.rmSync(home, { recursive: true, force: true });
});

test("remote `aiqa new` maps the dup flags to the v1 body (--related-to, --dup-dismiss, review, --dup-new=false)", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl: RemoteFetch = async (_input, init) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return jsonResponse({ id: "QA-0002" }, 201);
  };
  const base = ["bug", "--project", "aiqa", "--title", "T", "--description", "D"];
  const run = (extra: string[]) => runRemoteCommand("new", [...base, ...extra], remoteOptions(fetchImpl));
  await run(["--related-to", "QA-0001"]);
  await run(["--dup-dismiss", "--dup-check=review"]);
  await run(["--dup-new=false"]);
  await run(["--dup-new=true", "--no-dup-check"]);
  expect(bodies[0]).toMatchObject({ dupRelated: "QA-0001" });
  expect(bodies[1]).toMatchObject({ dupDismiss: true, dupCheck: "review" });
  expect(bodies[2]).not.toHaveProperty("dupNew");
  expect(bodies[3]).toMatchObject({ dupNew: true, noDupCheck: true });
  await expect(run(["--dup-reuse"])).rejects.toThrow(/requires a task id value/);
});
