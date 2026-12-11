import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { createTask, deleteTask, deleteProject, loadTask, setTaskZone } from "../../src/core/store";
import { createPrincipal } from "../../src/core/principals";
import { sha256Hex } from "../../src/core/crypto";
import { nowIso } from "../../src/core/task";
import { AuthorizationError, type RequestContext } from "../../src/core/context";
import {
  abandonLease,
  activeLeaseFor,
  claimTaskLease,
  forceReleaseLease,
  heartbeatLease,
  LeaseHeldError,
  LeaseInvalidError,
  LeaseNotOwnedError,
  MAX_LEASE_EXTENSION_MS,
  releaseLease,
} from "../../src/core/leases";

let tmpHome: string;

function base() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}

function ctxFor(principalId: string | null): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId,
    actor: principalId ?? "local-operator",
    principalType: "human",
    scopes: [],
    zones: ["*"],
  };
}

const LOCAL_CTX = ctxFor(null);

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-leases-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function eventsFor(taskId: string): { command: string; detail: Record<string, unknown> }[] {
  const db = getDb();
  const rows = db.query("SELECT command, detail FROM events WHERE task_id=? ORDER BY id").all(taskId) as
    { command: string; detail: string }[];
  return rows.map((r) => ({ command: r.command, detail: JSON.parse(r.detail) }));
}

function allEventDetailRaw(): string[] {
  const db = getDb();
  const rows = db.query("SELECT detail FROM events").all() as { detail: string }[];
  return rows.map((r) => r.detail);
}

test("claimTaskLease on a task actively leased by ANOTHER principal throws LeaseHeldError", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-holder", type: "agent" });
  const bob = createPrincipal({ name: "bob-intruder", type: "agent" });
  const first = claimTaskLease(db, id, ctxFor(alice.id));
  expect(first.lease.taskId).toBe(id);
  expect(first.rawToken.startsWith("aiqa_lease_")).toBe(true);

  expect(() => claimTaskLease(db, id, ctxFor(bob.id))).toThrow(LeaseHeldError);
  try {
    claimTaskLease(db, id, ctxFor(bob.id));
  } catch (err) {
    expect(err).toBeInstanceOf(LeaseHeldError);
    expect((err as LeaseHeldError).taskId).toBe(id);
    expect((err as LeaseHeldError).leaseId).toBe(first.lease.id);
  }
  // The holder's token is untouched by the rejected attempts.
  expect(() => heartbeatLease(db, first.lease.id, ctxFor(alice.id), first.rawToken)).not.toThrow();
});

test("the holder re-claiming its own active lease rotates the token: same lease, new raw token, old token invalid", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-recovering", type: "agent" });
  const first = claimTaskLease(db, id, ctxFor(alice.id));
  const second = claimTaskLease(db, id, ctxFor(alice.id));

  expect(second.lease.id).toBe(first.lease.id);
  expect(second.rawToken.startsWith("aiqa_lease_")).toBe(true);
  expect(second.rawToken).not.toBe(first.rawToken);
  expect((db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=? AND released_at IS NULL").get(id) as { c: number }).c).toBe(1);

  expect(() => heartbeatLease(db, first.lease.id, ctxFor(alice.id), first.rawToken)).toThrow(LeaseNotOwnedError);
  expect(() => heartbeatLease(db, first.lease.id, ctxFor(alice.id), second.rawToken)).not.toThrow();

  // Only hashes are stored and logged; neither raw token reaches the audit trail.
  const stored = JSON.stringify(db.query("SELECT * FROM task_leases").all()) + allEventDetailRaw().join("");
  expect(stored).not.toContain(first.rawToken);
  expect(stored).not.toContain(second.rawToken);
  expect(eventsFor(id).some((e) => e.command === "lease.token_rotate")).toBe(true);
});

test("two local-mode callers (principalId null) still exclude each other: the second claim throws LeaseHeldError and the first token survives", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const first = claimTaskLease(db, id, LOCAL_CTX);
  expect(() => claimTaskLease(db, id, LOCAL_CTX)).toThrow(LeaseHeldError);
  expect(() => heartbeatLease(db, first.lease.id, LOCAL_CTX, first.rawToken)).not.toThrow();
});

test("heartbeat, release and abandon recheck the task's CURRENT zone inside the transaction", () => {
  const db = getDb();
  const alice = createPrincipal({ name: "alice-zoned", type: "agent" });
  const zoned: RequestContext = { ...ctxFor(alice.id), zones: ["local"] };
  for (const op of ["heartbeat", "release", "abandon"] as const) {
    const id = createTask(base(), "# T\n", { type: "bug" });
    const claim = claimTaskLease(db, id, zoned);
    setTaskZone(db, id, "finance"); // a concurrent `zone set` moved the task out of alice's zones
    const call = () =>
      op === "heartbeat" ? heartbeatLease(db, claim.lease.id, zoned, claim.rawToken)
      : op === "release" ? releaseLease(db, claim.lease.id, zoned, claim.rawToken)
      : abandonLease(db, claim.lease.id, zoned, claim.rawToken, "x");
    expect(call).toThrow(AuthorizationError);
    expect(activeLeaseFor(db, id)?.id).toBe(claim.lease.id); // untouched
  }
});

test("an expired lease is reclaimed by a new claim, emitting a lease.reclaim event naming the previous principal + expiry", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-implementer", type: "agent" });
  const first = claimTaskLease(db, id, ctxFor(alice.id), { ttlMs: 1 });

  // Wait past the 1ms TTL.
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin briefly */ }

  const bob = createPrincipal({ name: "bob-implementer", type: "agent" });
  const second = claimTaskLease(db, id, ctxFor(bob.id));
  expect(second.lease.id).not.toBe(first.lease.id);
  expect(second.lease.principalId).toBe(bob.id);

  const reclaimEvents = eventsFor(id).filter((e) => e.command === "lease.reclaim");
  expect(reclaimEvents.length).toBe(1);
  expect(reclaimEvents[0].detail.lease_id).toBe(first.lease.id);
  expect(reclaimEvents[0].detail.previous_principal_id).toBe(alice.id);
  expect(reclaimEvents[0].detail.previous_expires_at).toBe(first.lease.expiresAt);
  expect(reclaimEvents[0].detail.reclaimed_by_principal_id).toBe(bob.id);

  // The reclaimed (stale) lease no longer counts as active.
  expect(activeLeaseFor(db, id)?.id).toBe(second.lease.id);
});

test("heartbeat with the correct token + principal extends expiry", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease, rawToken } = claimTaskLease(db, id, LOCAL_CTX, { ttlMs: 2_000 });
  const heartbeat1 = heartbeatLease(db, lease.id, LOCAL_CTX, rawToken, { ttlMs: 60_000 });
  expect(heartbeat1.expiresAt > lease.expiresAt).toBe(true);
});

test("heartbeat with a different lease's token is rejected", () => {
  const idA = createTask(base(), "# A\n", { type: "bug" });
  const idB = createTask(base(), "# B\n", { type: "bug" });
  const db = getDb();
  const a = claimTaskLease(db, idA, LOCAL_CTX);
  const b = claimTaskLease(db, idB, LOCAL_CTX);
  expect(() => heartbeatLease(db, a.lease.id, LOCAL_CTX, b.rawToken)).toThrow(LeaseNotOwnedError);
});

test("heartbeat by a different principal holding the correct raw token is rejected", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-hb", type: "agent" });
  const bob = createPrincipal({ name: "bob-hb", type: "agent" });
  const { lease, rawToken } = claimTaskLease(db, id, ctxFor(alice.id));
  expect(() => heartbeatLease(db, lease.id, ctxFor(bob.id), rawToken)).toThrow(LeaseNotOwnedError);
});

test("heartbeat on an expired lease is rejected (terminal, no resurrection)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease, rawToken } = claimTaskLease(db, id, LOCAL_CTX, { ttlMs: 1 });
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin */ }
  expect(() => heartbeatLease(db, lease.id, LOCAL_CTX, rawToken)).toThrow(LeaseInvalidError);
  try {
    heartbeatLease(db, lease.id, LOCAL_CTX, rawToken);
  } catch (err) {
    expect((err as LeaseInvalidError).code).toBe("lease_expired");
  }
});

test("heartbeat on a released lease is rejected", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease, rawToken } = claimTaskLease(db, id, LOCAL_CTX);
  releaseLease(db, lease.id, LOCAL_CTX, rawToken);
  expect(() => heartbeatLease(db, lease.id, LOCAL_CTX, rawToken)).toThrow(LeaseInvalidError);
  try {
    heartbeatLease(db, lease.id, LOCAL_CTX, rawToken);
  } catch (err) {
    expect((err as LeaseInvalidError).code).toBe("lease_released");
  }
});

test("release then release again is idempotent (no released_at overwrite); a NON-owner probing an already-released lease is rejected, not given a 200-equivalent success", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-rel", type: "agent" });
  const { lease, rawToken } = claimTaskLease(db, id, ctxFor(alice.id));
  const first = releaseLease(db, lease.id, ctxFor(alice.id), rawToken);
  expect(first.releasedAt).not.toBeNull();
  const second = releaseLease(db, lease.id, ctxFor(alice.id), rawToken);
  expect(second.releasedAt).toBe(first.releasedAt); // never overwritten

  const bob = createPrincipal({ name: "bob-rel", type: "agent" });
  expect(() => releaseLease(db, lease.id, ctxFor(bob.id), rawToken)).toThrow(LeaseNotOwnedError);
  // A wrong/garbage token from a non-owner is rejected too, never treated as an idempotent no-op.
  expect(() => releaseLease(db, lease.id, ctxFor(bob.id), "aiqa_lease_garbage")).toThrow(LeaseNotOwnedError);
});

test("abandon sets released_at and records the reason in the lease.abandon event", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease, rawToken } = claimTaskLease(db, id, LOCAL_CTX);
  const abandoned = abandonLease(db, lease.id, LOCAL_CTX, rawToken, "switching to a different approach");
  expect(abandoned.releasedAt).not.toBeNull();
  const abandonEvents = eventsFor(id).filter((e) => e.command === "lease.abandon");
  expect(abandonEvents.length).toBe(1);
  expect(abandonEvents[0].detail.lease_id).toBe(lease.id);
  expect(abandonEvents[0].detail.reason).toBe("switching to a different approach");
});

test("abandon and release both succeed on an EXPIRED (unreleased) lease -- unlike heartbeat, this is just cleanup", () => {
  const idA = createTask(base(), "# A\n", { type: "bug" });
  const idB = createTask(base(), "# B\n", { type: "bug" });
  const db = getDb();
  const a = claimTaskLease(db, idA, LOCAL_CTX, { ttlMs: 1 });
  const b = claimTaskLease(db, idB, LOCAL_CTX, { ttlMs: 1 });
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin */ }

  const releasedA = releaseLease(db, a.lease.id, LOCAL_CTX, a.rawToken);
  expect(releasedA.releasedAt).not.toBeNull();
  const abandonedB = abandonLease(db, b.lease.id, LOCAL_CTX, b.rawToken, "expired, cleaning up");
  expect(abandonedB.releasedAt).not.toBeNull();
});

test("forceReleaseLease bypasses ownership entirely at the core-function level (scope gating is an HTTP-layer concern), and requires a non-empty reason", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const alice = createPrincipal({ name: "alice-force", type: "agent" });
  const { lease } = claimTaskLease(db, id, ctxFor(alice.id));

  // A totally unrelated ctx (no token, no matching principal) still succeeds -- this function does
  // not check ownership at all.
  const admin = ctxFor(null);
  const forced = forceReleaseLease(db, lease.id, admin, "operator recovery");
  expect(forced.releasedAt).not.toBeNull();

  expect(() => forceReleaseLease(db, "LEASE-9999", admin, "")).toThrow();
  const id2 = createTask(base(), "# T2\n", { type: "bug" });
  const { lease: lease2 } = claimTaskLease(db, id2, LOCAL_CTX);
  expect(() => forceReleaseLease(db, lease2.id, admin, "   ")).toThrow(); // whitespace-only reason rejected
});

test("no raw lease token or its hash ever appears in any events.detail row", () => {
  const idA = createTask(base(), "# A\n", { type: "bug" });
  const idB = createTask(base(), "# B\n", { type: "bug" });
  const db = getDb();
  const a = claimTaskLease(db, idA, LOCAL_CTX, { ttlMs: 1 });
  const deadline = Date.now() + 20;
  while (Date.now() < deadline) { /* spin so idA's lease expires and gets reclaimed below */ }
  claimTaskLease(db, idA, LOCAL_CTX); // triggers a lease.reclaim event too
  const b = claimTaskLease(db, idB, LOCAL_CTX);
  heartbeatLease(db, b.lease.id, LOCAL_CTX, b.rawToken);
  releaseLease(db, b.lease.id, LOCAL_CTX, b.rawToken);

  const hashA = sha256Hex(a.rawToken);
  const hashB = sha256Hex(b.rawToken);
  for (const detail of allEventDetailRaw()) {
    expect(detail.includes(a.rawToken)).toBe(false);
    expect(detail.includes(b.rawToken)).toBe(false);
    expect(detail.includes(hashA)).toBe(false);
    expect(detail.includes(hashB)).toBe(false);
  }
});

test("a heartbeat emits no event at all", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease, rawToken } = claimTaskLease(db, id, LOCAL_CTX);
  const before = eventsFor(id).length;
  heartbeatLease(db, lease.id, LOCAL_CTX, rawToken);
  heartbeatLease(db, lease.id, LOCAL_CTX, rawToken);
  expect(eventsFor(id).length).toBe(before);
});

test("deleteTask on a leased task succeeds and removes its task_leases rows (FIX B1 regression)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  claimTaskLease(db, id, LOCAL_CTX);
  expect(() => deleteTask(id)).not.toThrow();
  const remaining = db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=?").get(id) as { c: number };
  expect(remaining.c).toBe(0);
  expect(() => loadTask(id)).toThrow();
});

test("deleteProject on a project with a leased task also succeeds and cleans up its task_leases rows", () => {
  const id = createTask({ ...base(), project: "leased-proj" }, "# T\n", { type: "bug" });
  const db = getDb();
  claimTaskLease(db, id, LOCAL_CTX);
  const result = deleteProject("leased-proj");
  expect(result.deletedTasks).toBe(1);
  const remaining = db.query("SELECT COUNT(*) AS c FROM task_leases WHERE task_id=?").get(id) as { c: number };
  expect(remaining.c).toBe(0);
});

test("claimTaskLease caps an oversized requested ttlMs at MAX_LEASE_EXTENSION_MS", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const { lease } = claimTaskLease(db, id, LOCAL_CTX, { ttlMs: 1_000_000_000_000 });
  const expected = Date.now() + MAX_LEASE_EXTENSION_MS;
  expect(Math.abs(new Date(lease.expiresAt).getTime() - expected)).toBeLessThan(5_000);
});
