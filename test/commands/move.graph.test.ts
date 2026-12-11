import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { readTask, taskFilePath } from "../../src/core/task";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { updateTask } from "../../src/core/store";
import { createPrincipal } from "../../src/core/principals";
import { claimTaskLease } from "../../src/core/leases";
import type { RequestContext } from "../../src/core/context";
import { createServer } from "../../src/server/server";
import type { ServerConfig } from "../../src/server/service-mode";
import { sha256Hex } from "../../src/core/crypto";
import { mintToken } from "../../src/core/principals";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-move-graph-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newFeature(): string {
  return runNew("feature", { project: "p", title: "Feature", description: "A feature task." });
}

function newOperations(): string {
  return runNew("operations", { project: "p", title: "Ops change", description: "An operations task." });
}

function eventsFor(taskId: string): { command: string; detail: Record<string, unknown> }[] {
  const db = getDb();
  const rows = db.query("SELECT command, detail FROM events WHERE task_id=? ORDER BY id").all(taskId) as
    { command: string; detail: string }[];
  return rows.map((r) => ({ command: r.command, detail: JSON.parse(r.detail) }));
}

function ctxWithScopes(scopes: RequestContext["scopes"], principalId: string | null = null): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId,
    actor: principalId ?? "local-operator",
    principalType: "human",
    scopes,
    zones: ["*"],
  };
}

// 1. A legal BACKWARD rework move on a feature task -- the headline capability of the rework edges.
test("a legal backward rework move (ready_for_final_review -> in_progress) on a feature task works", () => {
  const id = newFeature();
  // Forward-skip edges are always legal within a pipeline, so this reaches ready_for_final_review
  // directly without visiting every intermediate status.
  runMove(id, "ready_for_final_review");
  runMove(id, "in_progress");
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("in_progress");
  expect(body).toContain("moved to in_progress");
});

// 2. An illegal move is rejected, and the error names the sorted legal targets.
test("an illegal move (ready_for_final_review -> needs_regression) is rejected and names the sorted legal targets", () => {
  const id = newFeature();
  runMove(id, "ready_for_final_review");
  let thrown: Error | null = null;
  try {
    runMove(id, "needs_regression");
  } catch (e) {
    thrown = e as Error;
  }
  expect(thrown).not.toBeNull();
  // needs_regression is ALSO a MOVE_FORBIDDEN_TARGETS entry, so runMove's fence message (not the
  // workflow-graph message) is what actually surfaces here -- the fence runs before the graph
  // check. That's still a correct rejection of this illegal move; a genuinely illegal, non-forbidden
  // target for the graph message itself is exercised directly against the graph in
  // test/core/workflow.test.ts.
  expect(thrown!.message).toContain("aiqa pass");
});

// 3. Cross-workflow moves fail: a feature task cannot reach an operations-only status, and vice versa.
test("cross-workflow moves are rejected (membership, not just the edge graph)", () => {
  const featureId = newFeature();
  expect(() => runMove(featureId, "verifying")).toThrow(/not part of the "development" workflow/);

  const opsId = newOperations();
  expect(() => runMove(opsId, "ready_for_manual_test")).toThrow(/not part of the "operations" workflow/);
});

// 4. Each MOVE_FORBIDDEN_TARGETS entry is rejected and the message names its owning command.
test("MOVE_FORBIDDEN_TARGETS entries are rejected with a message naming the owning command", () => {
  const id = newFeature();
  expect(() => runMove(id, "done")).toThrow("Use `aiqa done` instead of `aiqa move ... done`");
  expect(() => runMove(id, "manual_test_failed")).toThrow(
    "Use `aiqa fail --note` instead of `aiqa move ... manual_test_failed`"
  );
  expect(() => runMove(id, "needs_regression")).toThrow(
    "Use `aiqa pass (set when regression_required is true)` instead of `aiqa move ... needs_regression`"
  );
});

// 5. --force permits an otherwise-illegal EDGE, and the audit trail records it.
test("--force permits an otherwise-illegal edge, and records forced:true in the event + History", () => {
  const id = newFeature();
  // backlog -> archived is a legal forward-ish edge (any status except done can move to archived).
  runMove(id, "archived");
  // archived's only unforced exit is backlog (see workflow.ts) -- archived -> ready_for_ai is an
  // illegal edge, not a MOVE_FORBIDDEN_TARGETS entry, so this is a clean edge-only rejection...
  expect(() => runMove(id, "ready_for_ai")).toThrow(/Illegal transition/);
  // ...that --force lifts.
  runMove(id, "ready_for_ai", { force: true });

  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("ready_for_ai");
  expect(body).toContain("moved to ready_for_ai (forced)");

  const events = eventsFor(id);
  const forcedMove = events.filter((e) => e.command === "move").pop();
  expect(forcedMove?.detail.forced).toBe(true);
});

// 6. --force does NOT bypass membership, MOVE_FORBIDDEN_TARGETS, or the lease gate.
test("--force does not bypass kind/status membership", () => {
  const featureId = newFeature();
  expect(() => runMove(featureId, "verifying", { force: true })).toThrow(/not part of the "development" workflow/);
});

test("--force does not bypass MOVE_FORBIDDEN_TARGETS", () => {
  const id = newFeature();
  expect(() => runMove(id, "done", { force: true })).toThrow("Use `aiqa done` instead of `aiqa move ... done`");
});

test("--force does not bypass the lease gate: a task held by another principal's active lease still refuses in_progress", () => {
  const id = newFeature();
  const db = getDb();
  const owner = createPrincipal({ name: "lease-owner", type: "agent" });
  const ownerCtx = ctxWithScopes(["lease:claim", "admin:policies"], owner.id);
  claimTaskLease(db, id, ownerCtx);

  // A DIFFERENT principal (the default local-operator identity, principalId: null), with
  // admin:policies granted (so the --force scope check itself passes) but no lease token, still
  // gets refused by the lease gate -- --force never touches that gate.
  const otherCtx = ctxWithScopes(["admin:policies"], null);
  expect(() => runMove(id, "in_progress", { force: true, ctx: otherCtx })).toThrow(/is leased by another principal/);
});

// 7. --force over HTTP: without admin:policies -> 403; with it -> 200.
test("--force over HTTP: 403 without admin:policies, 200 with it", async () => {
  const cfg: ServerConfig = {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: ["http://good.example"],
    trustedProxyIps: new Set(["127.0.0.1", "::1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: crypto.randomBytes(32),
    bootstrapTokenHash: sha256Hex("bootstrap-secret"),
    allowInsecureCookies: false,
  };
  const { server, url } = createServer({ port: 0, config: cfg });
  try {
    const id = newFeature();
    runMove(id, "archived");

    const principal = createPrincipal({ name: "no-admin-agent", type: "agent" });
    const { rawToken: noAdminToken } = mintToken({
      principalId: principal.id,
      scopes: ["task:read", "task:transition"],
      zones: ["*"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const res403 = await fetch(`${url}/api/tasks/${id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${noAdminToken}` },
      body: JSON.stringify({ status: "ready_for_ai", force: true }),
    });
    expect(res403.status).toBe(403);

    const adminPrincipal = createPrincipal({ name: "admin-agent", type: "agent" });
    const { rawToken: adminToken } = mintToken({
      principalId: adminPrincipal.id,
      scopes: ["task:read", "task:transition", "admin:policies"],
      zones: ["*"],
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const res200 = await fetch(`${url}/api/tasks/${id}/move`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ status: "ready_for_ai", force: true }),
    });
    expect(res200.status).toBe(200);
  } finally {
    server.stop(true);
  }
});

// 8. The G6 stats regression lives in test/commands/stats.test.ts ("a forced move is not silently
// dropped from the cycle-time replay") -- kept there, next to computeCycleTimeStats' other tests,
// rather than duplicated here.

// 9. A kind CHANGE that would strand the current status is rejected even under --force (membership
// is not force-liftable).
test("--force does not lift membership even when the WRITE also changes kind", () => {
  const opsId = newOperations();
  runMove(opsId, "verifying"); // legal forward move within the operations pipeline
  const { data, body } = readTask(taskFilePath(opsId));
  // Retype this task to "feature" (development workflow) while it sits on "verifying" -- a status
  // the development pipeline does not contain at all. updateTask() validates kind/status
  // membership against the NEW data.type unconditionally, so this must be rejected even though the
  // status field itself is not "changing" via a move -- and --force must not lift it.
  expect(() =>
    updateTask(opsId, { ...data, type: "feature" }, body, "move", { from: "verifying", to: "verifying" }, { forceTransition: true })
  ).toThrow(/not part of the "development" workflow/);
});
