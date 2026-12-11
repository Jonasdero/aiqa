import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { runNew } from "../../src/commands/new";
import { runPolicySet, runPolicyShow } from "../../src/commands/policy";
import { getTaskPolicy } from "../../src/core/store";
import { LEGACY_POLICY, POLICY_COLUMNS, POLICY_KEYS, policyFlagName, type TaskPolicy } from "../../src/core/policy";
import { AuthorizationError, SCOPES, type RequestContext } from "../../src/core/context";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-policy-cmd-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newTask(): string {
  return runNew("bug", { project: "photon", title: "Bug", description: "Policy CLI surface." });
}

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome } as Record<string, string>,
  });
  const code = await proc.exited;
  return {
    code,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

// --- CLI parsing: all seven flags, all three value shapes ---------------------------------------

test("aiqa policy set parses ALL SEVEN flags in bare, =true and =false shapes", async () => {
  const id = newTask();

  for (const key of POLICY_KEYS) {
    const flag = policyFlagName(key);

    const bare = await cli(["policy", "set", id, `--${flag}`]);
    expect(bare.code).toBe(0);
    expect(bare.stdout).toContain(`${id} ${POLICY_COLUMNS[key]}=true`);
    expect(getTaskPolicy(id)[key]).toBe(true);

    const explicitFalse = await cli(["policy", "set", id, `--${flag}=false`]);
    expect(explicitFalse.code).toBe(0);
    expect(explicitFalse.stdout).toContain(`${id} ${POLICY_COLUMNS[key]}=false`);
    expect(getTaskPolicy(id)[key]).toBe(false);

    const explicitTrue = await cli(["policy", "set", id, `--${flag}=true`]);
    expect(explicitTrue.code).toBe(0);
    expect(getTaskPolicy(id)[key]).toBe(true);
  }
});

test("aiqa policy set rejects a non-boolean flag value, naming the offending flag", async () => {
  const id = newTask();
  const result = await cli(["policy", "set", id, "--enforce-scope=maybe"]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("--enforce-scope must be =true or =false");
});

test("aiqa policy set with ZERO policy flags fails instead of writing an all-false row", async () => {
  const id = newTask();
  const result = await cli(["policy", "set", id]);
  expect(result.code).not.toBe(0);
  expect(result.stderr).toContain("no policy flags given");
  expect(getTaskPolicy(id)).toEqual(LEGACY_POLICY);
});

test("aiqa policy set is a PARTIAL OVERLAY across two successive calls", async () => {
  const id = newTask();
  expect((await cli(["policy", "set", id, "--enforce-scope"])).code).toBe(0);
  expect((await cli(["policy", "set", id, "--require-human-approval"])).code).toBe(0);

  const policy = getTaskPolicy(id);
  expect(policy.enforceScope).toBe(true);
  expect(policy.requireHumanApproval).toBe(true);
  expect(policy.requireCleanWorktree).toBe(false);
});

test("aiqa policy set prints ONLY the flags it changed", async () => {
  const id = newTask();
  const result = await cli(["policy", "set", id, "--enforce-scope"]);
  expect(result.stdout.trim().split("\n")).toEqual([`${id} enforce_scope=true`]);
});

// --- policy show --------------------------------------------------------------------------------

test("aiqa policy show --json returns all seven resolved booleans, all false on a legacy task", async () => {
  const id = newTask();
  const result = await cli(["policy", "show", id, "--json"]);
  expect(result.code).toBe(0);
  const parsed = JSON.parse(result.stdout) as TaskPolicy;
  expect(Object.keys(parsed).sort()).toEqual([...POLICY_KEYS].sort());
  for (const key of POLICY_KEYS) expect(parsed[key]).toBe(false);
});

test("aiqa policy show renders one column=value line per flag and reflects a set flag", async () => {
  const id = newTask();
  await cli(["policy", "set", id, "--require-verification-success"]);
  const result = await cli(["policy", "show", id]);
  expect(result.code).toBe(0);
  const lines = result.stdout.trim().split("\n");
  expect(lines.length).toBe(7);
  expect(lines).toContain("require_verification_success=true");
  expect(lines).toContain("enforce_scope=false");
});

test("an unknown policy subcommand exits 1", async () => {
  const result = await cli(["policy", "bogus", "QA-0001"]);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("Unknown policy subcommand: bogus");
});

// --- scope enforcement --------------------------------------------------------------------------

function ctxWith(scopes: readonly string[]): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId: null,
    actor: "op",
    principalType: "human",
    scopes: scopes as RequestContext["scopes"],
    zones: ["*"],
  };
}

test("runPolicySet/runPolicyShow still require the admin:policies scope", () => {
  const id = newTask();
  const withoutScope = ctxWith(SCOPES.filter((s) => s !== "admin:policies"));
  expect(() => runPolicySet(id, { enforceScope: true }, withoutScope)).toThrow(AuthorizationError);
  expect(() => runPolicyShow(id, withoutScope)).toThrow(AuthorizationError);

  const withScope = ctxWith(["admin:policies"]);
  expect(runPolicySet(id, { enforceScope: true }, withScope).enforceScope).toBe(true);
  expect(runPolicyShow(id, withScope).enforceScope).toBe(true);
});

test("runPolicySet still accepts the Phase 8 boolean call shape, meaning require_independent_reviewer", () => {
  const id = newTask();
  const resolved = runPolicySet(id, true);
  expect(resolved.requireIndependentReviewer).toBe(true);
  expect(resolved.enforceScope).toBe(false);
});
