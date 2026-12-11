import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runZoneSet } from "../../src/commands/zone";
import { getDb } from "../../src/core/db";
import { createPrincipal, mintToken } from "../../src/core/principals";
import { AuthorizationError, ZONE_WILDCARD, type RequestContext } from "../../src/core/context";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-zone-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function taskInZone(zone: string): string {
  return runNew("bug", {
    project: "photon",
    title: "Zone-bound task",
    description: "A task created directly into a specific zone.",
    zone,
    "no-dup-check": true,
  });
}

function ctxWithZones(zones: string[]): RequestContext {
  return {
    requestId: "req-zone-test",
    principalId: null,
    actor: "zone-tester",
    principalType: "agent",
    scopes: [],
    zones,
  };
}

function taskVersion(id: string): number {
  const row = getDb().query("SELECT version FROM tasks WHERE id=?").get(id) as { version: number };
  return row.version;
}

test("zone set succeeds under a wildcard ctx (bare CLI usage, no ctx passed)", () => {
  const id = taskInZone("local");
  const result = runZoneSet(id, { zone: "finance" });
  expect(result.fromZone).toBe("local");
  expect(result.toZone).toBe("finance");

  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("finance");
});

test("zone set bumps version by exactly 1", () => {
  const id = taskInZone("local");
  const before = taskVersion(id);
  const result = runZoneSet(id, { zone: "ops" });
  expect(result.version).toBe(before + 1);
  expect(taskVersion(id)).toBe(before + 1);
});

test("zone set records an event", () => {
  const id = taskInZone("local");
  runZoneSet(id, { zone: "ops" });
  const row = getDb().query("SELECT command, task_id FROM events WHERE task_id=? AND command='zone.set'").get(id) as
    | { command: string; task_id: string }
    | null;
  expect(row).not.toBeNull();
  expect(row?.command).toBe("zone.set");
});

// The important case (see runZoneSet's comment): a principal entitled only to the TARGET zone must
// still be rejected, because it is not entitled to the zone the task is moving OUT of.
test("zone set fails when the ctx is NOT entitled to the task's CURRENT zone", () => {
  const id = taskInZone("finance");
  const ctx = ctxWithZones(["team-a"]); // entitled to the target, not the current zone
  expect(() => runZoneSet(id, { zone: "team-a" }, ctx)).toThrow(AuthorizationError);
  try {
    runZoneSet(id, { zone: "team-a" }, ctx);
    throw new Error("expected runZoneSet to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(AuthorizationError);
    expect((err as AuthorizationError).code).toBe("forbidden_zone");
    expect((err as Error).message).toContain("finance");
  }
  // Unchanged: the write must never have landed.
  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("finance");
});

test("zone set fails when the ctx is NOT entitled to the TARGET zone", () => {
  const id = taskInZone("team-a");
  const ctx = ctxWithZones(["team-a"]); // entitled to the current zone, not the target
  try {
    runZoneSet(id, { zone: "finance" }, ctx);
    throw new Error("expected runZoneSet to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(AuthorizationError);
    expect((err as AuthorizationError).code).toBe("forbidden_zone");
    expect((err as Error).message).toContain("finance");
  }
  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("team-a");
});

test("zone set succeeds for a ctx entitled to both endpoints", () => {
  const id = taskInZone("team-a");
  const ctx = ctxWithZones(["team-a", "finance"]);
  const result = runZoneSet(id, { zone: "finance" }, ctx);
  expect(result.toZone).toBe("finance");
});

test("zone set rejects an unknown target slug", () => {
  const id = taskInZone("local");
  expect(() => runZoneSet(id, { zone: "bogus" })).toThrow(/--zone must be one of:/);
});

test("zone set requires --zone", () => {
  const id = taskInZone("local");
  expect(() => runZoneSet(id, {})).toThrow("--zone is required");
});

test("zone set throws Task not found for an unknown id", () => {
  expect(() => runZoneSet("QA-9999", { zone: "finance" })).toThrow(/Task not found/);
});

test("ZONE_WILDCARD alone (a token grant) is never accepted as a --zone target value", () => {
  const id = taskInZone("local");
  expect(() => runZoneSet(id, { zone: ZONE_WILDCARD })).toThrow(/--zone must be one of:/);
});

// An install whose database already holds a zone outside ZONES (for example one from a previous
// AIQA_ZONES list) must keep it usable when AIQA_ZONES is unset.
test("a zone already held by a task stays valid without AIQA_ZONES", () => {
  const legacy = taskInZone("local");
  getDb().query("UPDATE tasks SET zone='legacy-a' WHERE id=?").run(legacy);

  const created = taskInZone("legacy-a");
  expect((getDb().query("SELECT zone FROM tasks WHERE id=?").get(created) as { zone: string }).zone).toBe("legacy-a");

  const moved = taskInZone("local");
  expect(runZoneSet(moved, { zone: "legacy-a" }).toZone).toBe("legacy-a");

  const principal = createPrincipal({ name: "legacy-agent", type: "agent" });
  const { record } = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["legacy-a"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() });
  expect(record.zones).toEqual(["legacy-a"]);
});

test("a zone neither configured nor in use stays rejected, and \"*\" is never a task zone", () => {
  const legacy = taskInZone("local");
  getDb().query("UPDATE tasks SET zone='legacy-a' WHERE id=?").run(legacy);
  expect(() => taskInZone("never-used")).toThrow(/--zone must be one of:/);
  expect(() => runZoneSet(legacy, { zone: "never-used" })).toThrow(/--zone must be one of:/);
  expect(() => taskInZone(ZONE_WILDCARD)).toThrow(/--zone must be one of:/);
  expect(() => runZoneSet(legacy, { zone: ZONE_WILDCARD })).toThrow(/--zone must be one of:/);
  const principal = createPrincipal({ name: "never-agent", type: "agent" });
  expect(() => mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["never-used"], expiresAt: new Date(Date.now() + 86_400_000).toISOString() })).toThrow(/Unknown zone/);
});
