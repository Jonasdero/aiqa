import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import {
  defaultPolicyForRisk,
  LEGACY_POLICY,
  policyDisableHint,
  policyEquals,
  policyFlagName,
  POLICY_COLUMNS,
  POLICY_KEYS,
  type TaskPolicy,
} from "../../src/core/policy";
import {
  getIndependentReviewPolicy,
  getTaskPolicy,
  setIndependentReviewPolicy,
  setTaskPolicy,
} from "../../src/core/store";
import { getDb } from "../../src/core/db";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-policy-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newTask(): string {
  return runNew("bug", { project: "photon", title: "Bug", description: "Policy resolution." });
}

test("a task with no task_policy row resolves to LEGACY_POLICY: all seven flags false", () => {
  const id = newTask();
  const row = getDb().query("SELECT task_id FROM task_policy WHERE task_id=?").get(id);
  expect(row).toBeNull();

  const policy = getTaskPolicy(id);
  expect(POLICY_KEYS.length).toBe(7);
  for (const key of POLICY_KEYS) expect(policy[key]).toBe(false);
  expect(policyEquals(policy, LEGACY_POLICY)).toBe(true);
});

test("defaultPolicyForRisk matches the documented cumulative tier table for all four risk tiers", () => {
  expect(defaultPolicyForRisk("low")).toEqual({
    requireFreshVerification: true,
    requireIndependentReviewer: false,
    enforceScope: false,
    enforceRepoBinding: false,
    requireCleanWorktree: false,
    requireVerificationSuccess: false,
    requireHumanApproval: false,
  } satisfies TaskPolicy);

  expect(defaultPolicyForRisk("medium")).toEqual({
    requireFreshVerification: true,
    requireIndependentReviewer: true,
    enforceScope: true,
    enforceRepoBinding: true,
    requireCleanWorktree: false,
    requireVerificationSuccess: false,
    requireHumanApproval: false,
  } satisfies TaskPolicy);

  expect(defaultPolicyForRisk("high")).toEqual({
    requireFreshVerification: true,
    requireIndependentReviewer: true,
    enforceScope: true,
    enforceRepoBinding: true,
    requireCleanWorktree: true,
    requireVerificationSuccess: true,
    requireHumanApproval: false,
  } satisfies TaskPolicy);

  expect(defaultPolicyForRisk("regulated")).toEqual({
    requireFreshVerification: true,
    requireIndependentReviewer: true,
    enforceScope: true,
    enforceRepoBinding: true,
    requireCleanWorktree: true,
    requireVerificationSuccess: true,
    requireHumanApproval: true,
  } satisfies TaskPolicy);
});

test("the low tier is NOT the legacy policy: it enables require_fresh_verification, so a low-risk task still gets a row", () => {
  expect(policyEquals(defaultPolicyForRisk("low"), LEGACY_POLICY)).toBe(false);
});

test("an unrecognized risk string lands on the medium tier, never on the most lenient tier", () => {
  expect(defaultPolicyForRisk("nonsense")).toEqual(defaultPolicyForRisk("medium"));
  expect(defaultPolicyForRisk("")).toEqual(defaultPolicyForRisk("medium"));
});

test('the legacy "med" risk alias resolves through coerceRisk to the medium tier', () => {
  expect(defaultPolicyForRisk("med")).toEqual(defaultPolicyForRisk("medium"));
});

test("setTaskPolicy is a partial overlay in both directions: absent flags keep their stored values", () => {
  const id = newTask();

  const afterFirst = setTaskPolicy(id, { enforceScope: true });
  expect(afterFirst.enforceScope).toBe(true);
  expect(afterFirst.requireIndependentReviewer).toBe(false);
  expect(afterFirst.requireHumanApproval).toBe(false);

  // Second, disjoint call must NOT reset enforceScope.
  const afterSecond = setTaskPolicy(id, { requireHumanApproval: true });
  expect(afterSecond.enforceScope).toBe(true);
  expect(afterSecond.requireHumanApproval).toBe(true);

  // Overlaying false back off leaves the other flag alone.
  const afterThird = setTaskPolicy(id, { enforceScope: false });
  expect(afterThird.enforceScope).toBe(false);
  expect(afterThird.requireHumanApproval).toBe(true);

  expect(getTaskPolicy(id)).toEqual(afterThird);
});

test("the first setTaskPolicy on a legacy task creates the row from LEGACY_POLICY, never tightening the other six", () => {
  const id = newTask();
  setTaskPolicy(id, { enforceScope: true });
  const policy = getTaskPolicy(id);
  const expected: TaskPolicy = { ...LEGACY_POLICY, enforceScope: true };
  expect(policy).toEqual(expected);
});

test("setTaskPolicy with zero flags throws instead of writing an all-false row", () => {
  const id = newTask();
  expect(() => setTaskPolicy(id, {})).toThrow(/no policy flags/i);
  expect(getDb().query("SELECT task_id FROM task_policy WHERE task_id=?").get(id)).toBeNull();
});

test("setTaskPolicy throws for an unknown task id", () => {
  expect(() => setTaskPolicy("QA-9999", { enforceScope: true })).toThrow(/Task not found/);
});

test("set/getIndependentReviewPolicy still round-trip and touch ONLY their own column", () => {
  const id = newTask();
  setTaskPolicy(id, { requireCleanWorktree: true });

  setIndependentReviewPolicy(id, true);
  expect(getIndependentReviewPolicy(id)).toBe(true);
  expect(getTaskPolicy(id)).toEqual({
    ...LEGACY_POLICY,
    requireCleanWorktree: true,
    requireIndependentReviewer: true,
  } satisfies TaskPolicy);

  setIndependentReviewPolicy(id, false);
  expect(getIndependentReviewPolicy(id)).toBe(false);
  expect(getTaskPolicy(id).requireCleanWorktree).toBe(true);
});

test("policy_set events record ONLY the changed subset, keyed by column name", () => {
  const id = newTask();
  setTaskPolicy(id, { enforceScope: true });
  const row = getDb()
    .query("SELECT detail FROM events WHERE task_id=? AND command='policy_set' ORDER BY id DESC LIMIT 1")
    .get(id) as { detail: string };
  expect(JSON.parse(row.detail)).toEqual({ enforce_scope: true });
});

test("policyFlagName/policyDisableHint derive the CLI spelling from the column name for all seven flags", () => {
  for (const key of POLICY_KEYS) {
    expect(policyFlagName(key)).toBe(POLICY_COLUMNS[key].replace(/_/g, "-"));
    expect(policyDisableHint("QA-0001", key)).toBe(`aiqa policy set QA-0001 --${policyFlagName(key)}=false`);
  }
});

test("allow_auto_merge is deliberately absent from this phase: no flag, no column", () => {
  expect(Object.values(POLICY_COLUMNS)).not.toContain("allow_auto_merge");
  const columns = (getDb().query("PRAGMA table_info(task_policy)").all() as Array<{ name: string }>).map((c) => c.name);
  expect(columns).not.toContain("allow_auto_merge");
});
