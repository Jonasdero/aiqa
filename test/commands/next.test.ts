import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { nextForRole, blockedCandidatesForRole } from "../../src/commands/next";
import { AuthorizationError, localHumanContext, ZONE_WILDCARD, type RequestContext } from "../../src/core/context";
import { getDb } from "../../src/core/db";
import * as store from "../../src/core/store";
import { createTask, addDependency } from "../../src/core/store";
import { type TaskData } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-next-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// Ids are now allocated by the store in creation order (QA-0001, QA-0002, ...), so this fixture
// ignores any `id` override (fixtures are created in the same order the original hand-assigned
// ids implied) and seeds through createTask so the row exists where nextForRole/queryTasks reads.
function writeFixture(overrides: Partial<TaskData>): void {
  const { id: _ignoredId, ...rest } = overrides;
  const defaults: Omit<TaskData, "id"> = {
    type: "bug",
    project: "photon",
    status: "ready_for_ai",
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
  };
  createTask({ ...defaults, ...rest }, "# Fixture\n", {});
}

test("returns null when no task is ready for the workspace", () => {
  expect(nextForRole("implementer")).toBeNull();
});

test("throws on an invalid role", () => {
  expect(() => nextForRole("designer")).toThrow("Invalid role: designer");
});

test("picks the oldest created_at among an implementer's eligible statuses", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai", created_at: "2026-01-02T00:00:00.000Z" });
  writeFixture({ id: "QA-0002", status: "manual_test_failed", created_at: "2026-01-01T00:00:00.000Z" });
  writeFixture({ id: "QA-0003", status: "needs_regression", created_at: "2026-01-03T00:00:00.000Z" });
  const result = nextForRole("implementer");
  expect(result?.id).toBe("QA-0002");
});

test("touching the older task does not let a newer, untouched task cut ahead of it", () => {
  writeFixture({
    id: "QA-0001",
    status: "ready_for_ai",
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-06-01T00:00:00.000Z",
  });
  writeFixture({
    id: "QA-0002",
    status: "ready_for_ai",
    created_at: "2026-01-02T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
  });
  const result = nextForRole("implementer");
  expect(result?.id).toBe("QA-0001");
});

test("tester role only matches ready_for_manual_test", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  writeFixture({ id: "QA-0002", status: "ready_for_manual_test" });
  const result = nextForRole("tester");
  expect(result?.id).toBe("QA-0002");
});

test("reviewer role only matches ready_for_final_review", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_manual_test" });
  writeFixture({ id: "QA-0002", status: "ready_for_final_review" });
  const result = nextForRole("reviewer");
  expect(result?.id).toBe("QA-0002");
});

test("filters candidates by project", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai", project: "photon" });
  writeFixture({ id: "QA-0002", status: "ready_for_ai", project: "titan" });
  const result = nextForRole("implementer", { project: "titan" });
  expect(result?.id).toBe("QA-0002");
});

test("ignores tasks whose status is not in the role's eligible set", () => {
  writeFixture({ id: "QA-0001", status: "done" });
  writeFixture({ id: "QA-0002", status: "backlog" });
  expect(nextForRole("implementer")).toBeNull();
});

test("a claimed task is not returned again by a second call in the same session", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai", created_at: "2026-01-01T00:00:00.000Z" });
  writeFixture({ id: "QA-0002", status: "ready_for_ai", created_at: "2026-01-02T00:00:00.000Z" });
  const first = nextForRole("implementer", { sessionId: "session-a" });
  const second = nextForRole("implementer", { sessionId: "session-a" });
  expect(first?.id).toBe("QA-0001");
  expect(second?.id).toBe("QA-0002");
  expect(second?.id).not.toBe(first?.id);
});

test("once every candidate is claimed, next returns null instead of re-handing out a claimed task", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  nextForRole("implementer");
  expect(nextForRole("implementer")).toBeNull();
});

test("an expired claim becomes eligible again", async () => {
  process.env.AIQA_CLAIM_TTL_MS = "5";
  try {
    writeFixture({ id: "QA-0001", status: "ready_for_ai" });
    const first = nextForRole("implementer", { sessionId: "session-a" });
    expect(first?.id).toBe("QA-0001");
    expect(nextForRole("implementer", { sessionId: "session-b" })).toBeNull();
    await Bun.sleep(20);
    const afterExpiry = nextForRole("implementer", { sessionId: "session-b" });
    expect(afterExpiry?.id).toBe("QA-0001");
  } finally {
    delete process.env.AIQA_CLAIM_TTL_MS;
  }
});

test("nextForRole checks blocked status via the shared aggregate query instead of one blockingDependencies call per candidate", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  writeFixture({ id: "QA-0002", status: "ready_for_ai" });
  writeFixture({ id: "QA-0003", status: "ready_for_ai" });
  const spy = spyOn(store, "blockingDependencies");
  try {
    const result = nextForRole("implementer");
    expect(result?.id).toBe("QA-0001");
    // The per-candidate dependency lookup is never invoked -- the aggregate blocked-ids query
    // (progressAndBlocked) replaces it, so this stays a constant number of calls (zero) no matter
    // how many eligible candidates exist.
    expect(spy).toHaveBeenCalledTimes(0);
  } finally {
    spy.mockRestore();
  }
});

test("blockedCandidatesForRole only fetches blockedBy detail for candidates the aggregate says are blocked", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  writeFixture({ id: "QA-0002", status: "ready_for_ai" });
  writeFixture({ id: "QA-0003", status: "ready_for_ai" }); // the blocker, still backlog/not-done
  addDependency("QA-0002", "QA-0003");

  const spy = spyOn(store, "blockingDependencies");
  try {
    const report = blockedCandidatesForRole("implementer");
    expect(report).toHaveLength(1);
    expect(report[0].id).toBe("QA-0002");
    expect(report[0].blockedBy[0].id).toBe("QA-0003");
    // Detail lookup ran only for the one actually-blocked candidate, not for all three eligible ones.
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith("QA-0002");
  } finally {
    spy.mockRestore();
  }
});

test("an explicit priority wins over updated_at when they disagree", () => {
  writeFixture({
    id: "QA-0001",
    status: "ready_for_ai",
    priority: 100,
    updated_at: "2026-01-01T00:00:00.000Z",
  });
  writeFixture({
    id: "QA-0002",
    status: "ready_for_ai",
    priority: 1,
    updated_at: "2026-01-05T00:00:00.000Z",
  });
  const result = nextForRole("implementer");
  expect(result?.id).toBe("QA-0002");
});

test("claim path succeeds with an explicit localHumanContext() (existing CLI behavior unbroken)", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  const result = nextForRole("implementer", { ctx: localHumanContext() });
  expect(result?.id).toBe("QA-0001");
});

test("claim path denies via AuthorizationError (not a silent false) when scopes lack lease:claim", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  const ctx: RequestContext = {
    requestId: "req-no-scope",
    principalId: null,
    actor: null,
    principalType: "human",
    scopes: [],
    zones: [ZONE_WILDCARD],
  };
  expect(() => nextForRole("implementer", { ctx })).toThrow(AuthorizationError);

  // The row must not have been mutated by the rejected attempt.
  const db = getDb();
  const row = db.query("SELECT claimed_by FROM tasks WHERE id = 'QA-0001'").get() as { claimed_by: string | null };
  expect(row.claimed_by).toBeNull();
});

test("claiming a task in a zone outside ctx.zones is denied and the row is not mutated", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  const db = getDb();
  db.query("UPDATE tasks SET zone = 'restricted' WHERE id = 'QA-0001'").run();

  const ctx: RequestContext = {
    requestId: "req-wrong-zone",
    principalId: null,
    actor: null,
    principalType: "human",
    scopes: ["lease:claim"],
    zones: ["local"], // does not include "restricted" or the wildcard
  };
  expect(nextForRole("implementer", { ctx })).toBeNull();

  const row = db.query("SELECT claimed_by FROM tasks WHERE id = 'QA-0001'").get() as { claimed_by: string | null };
  expect(row.claimed_by).toBeNull();
});

test("a matching zone (or the wildcard) allows the claim to proceed", () => {
  writeFixture({ id: "QA-0001", status: "ready_for_ai" });
  const db = getDb();
  db.query("UPDATE tasks SET zone = 'restricted' WHERE id = 'QA-0001'").run();

  const ctx: RequestContext = {
    requestId: "req-matching-zone",
    principalId: null,
    actor: null,
    principalType: "human",
    scopes: ["lease:claim"],
    zones: ["restricted"],
  };
  expect(nextForRole("implementer", { ctx })?.id).toBe("QA-0001");
});

test("claiming a nonexistent task id does not throw (F6) -- treated as a failed claim, and the loop still claims the next candidate", () => {
  // QA-0001 sorts first (lower priority number = higher priority); QA-0002 is the fallback the
  // claim loop should reach once QA-0001's zone lookup comes back null. Both rows genuinely exist
  // in the DB throughout -- taskZoneOrNull is spied to return null for QA-0001 only, simulating a
  // candidate that vanished between the initial SELECT (queryTasks) and the claim loop's per-
  // candidate zone check, without relying on real cross-call interleaving (nextForRole is a single
  // synchronous call, so a real delete-in-between isn't otherwise observable from a test).
  writeFixture({ id: "QA-0001", status: "ready_for_ai", priority: 1 });
  writeFixture({ id: "QA-0002", status: "ready_for_ai", priority: 100 });

  const realTaskZoneOrNull = store.taskZoneOrNull;
  const spy = spyOn(store, "taskZoneOrNull").mockImplementation((db, taskId) =>
    taskId === "QA-0001" ? null : realTaskZoneOrNull(db, taskId)
  );
  try {
    const result = nextForRole("implementer");
    expect(result?.id).toBe("QA-0002");
  } finally {
    spy.mockRestore();
  }
});

test("existing CAS-on-expiry semantics are preserved when a RequestContext is threaded through", async () => {
  process.env.AIQA_CLAIM_TTL_MS = "5";
  try {
    writeFixture({ id: "QA-0001", status: "ready_for_ai" });
    const ctx = localHumanContext();
    const first = nextForRole("implementer", { sessionId: "session-a", ctx });
    expect(first?.id).toBe("QA-0001");
    expect(nextForRole("implementer", { sessionId: "session-b", ctx })).toBeNull();
    await Bun.sleep(20);
    const afterExpiry = nextForRole("implementer", { sessionId: "session-b", ctx });
    expect(afterExpiry?.id).toBe("QA-0001");
  } finally {
    delete process.env.AIQA_CLAIM_TTL_MS;
  }
});
