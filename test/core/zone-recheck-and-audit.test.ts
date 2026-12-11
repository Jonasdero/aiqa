import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import {
  createRegression,
  createTask,
  createVerificationRun,
  deleteProject,
  deleteTask,
  loadTask,
  setTaskZone,
  taskExists,
  updateTask,
} from "../../src/core/store";
import { runMove } from "../../src/commands/move";
import { runComment } from "../../src/commands/comment";
import { runPriority } from "../../src/commands/priority";
import { runPapercutAdd, runPapercutPromote, runPapercutResolve } from "../../src/commands/papercut";
import { AuthorizationError, type RequestContext } from "../../src/core/context";
import { DEFAULT_PRIORITY, nowIso, type TaskData } from "../../src/core/task";
import { regressionsDir } from "../../src/core/paths";

let tmpHome: string;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-zone-recheck-"));
  process.env.AIQA_HOME = tmpHome;
});
afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function fields(over: Partial<TaskData> = {}): Omit<TaskData, "id"> {
  const now = nowIso();
  return {
    type: "bug", project: "p", status: "backlog", risk: "medium", priority: DEFAULT_PRIORITY,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: now, updated_at: now, ...over,
  };
}

function ctxFor(zones: string[], over: Partial<RequestContext> = {}): RequestContext {
  return {
    requestId: "req-1", principalId: "PRN-0001", actor: "agent-a", principalType: "agent",
    scopes: ["task:update", "task:transition", "task:delete"], zones, ...over,
  };
}

function lastEvent(command: string): { actor: string | null; detail: Record<string, unknown> } {
  const row = getDb().query("SELECT actor, detail FROM events WHERE command=? ORDER BY id DESC LIMIT 1").get(command) as
    { actor: string | null; detail: string };
  return { actor: row.actor, detail: JSON.parse(row.detail) };
}

// --- F5: zone is rechecked against the CURRENT row inside the mutation ---------------------------

function reassignedTask(): string {
  const id = createTask(fields(), "# T\n", { type: "bug" });
  // The route-level zone check passed while the task was in "local"; then it was reassigned.
  setTaskZone(getDb(), id, "finance");
  return id;
}

test("runMove rejects a task that left the principal's zone after the route check", () => {
  const id = reassignedTask();
  expect(() => runMove(id, "ready_for_ai", { ctx: ctxFor(["local"]) })).toThrow(AuthorizationError);
  expect(loadTask(id).data.status).toBe("backlog");
});

test("runComment rejects a task that left the principal's zone after the route check", () => {
  const id = reassignedTask();
  expect(() => runComment(id, "late comment", ctxFor(["local"]))).toThrow(AuthorizationError);
  expect(loadTask(id).body).not.toContain("late comment");
});

test("runPriority rejects a task that left the principal's zone after the route check", () => {
  const id = reassignedTask();
  expect(() => runPriority(id, { rank: 7 }, ctxFor(["local"]))).toThrow(AuthorizationError);
  expect(loadTask(id).data.priority).toBe(DEFAULT_PRIORITY);
});

test("updateTask rejects a write whose ctx no longer covers the task's current zone", () => {
  const id = reassignedTask();
  const { data, body } = loadTask(id);
  expect(() => updateTask(id, { ...data, priority: 3 }, body, "api_v1.update", {}, { ctx: ctxFor(["local"]) })).toThrow(AuthorizationError);
  expect(loadTask(id).data.priority).toBe(DEFAULT_PRIORITY);
});

test("updateTask still writes when the ctx covers the task's current zone", () => {
  const id = reassignedTask();
  const { data, body } = loadTask(id);
  updateTask(id, { ...data, priority: 3 }, body, "api_v1.update", {}, { ctx: ctxFor(["finance"]) });
  expect(loadTask(id).data.priority).toBe(3);
});

// --- F14: deleteProject checks every discovered task's zone inside its own transaction -----------

test("deleteProject rejects when a task in the project is outside the principal's zones and deletes nothing", () => {
  const a = createTask(fields({ project: "gone" }), "# A\n", { type: "bug" });
  const b = createTask(fields({ project: "gone" }), "# B\n", { type: "bug" });
  setTaskZone(getDb(), b, "finance");
  expect(() => deleteProject("gone", ctxFor(["local"]))).toThrow(AuthorizationError);
  expect(taskExists(a)).toBe(true);
  expect(taskExists(b)).toBe(true);
});

// --- F10: deleteProject also removes regression projections --------------------------------------

test("deleteProject removes the regression markdown files of the deleted tasks", () => {
  const a = createTask(fields({ project: "gone" }), "# A\n", { type: "bug" });
  const regId = createRegression(a, { mode: "manual", command: "", expected: "", title: "smoke", created_at: nowIso() }, null);
  const regFile = path.join(regressionsDir(), `${regId}.md`);
  expect(fs.existsSync(regFile)).toBe(true);
  deleteProject("gone");
  expect(fs.existsSync(regFile)).toBe(false);
});

// --- F9: the authenticated principal reaches the audit trail ------------------------------------

test("createTask records the authenticated principal on its new event", () => {
  createTask(fields(), "# T\n", { type: "bug" }, ctxFor(["local"]));
  const ev = lastEvent("new");
  expect(ev.detail.principal_id).toBe("PRN-0001");
  expect(ev.actor).toBe("agent-a");
});

test("deleteTask records the authenticated principal on its task_deleted event", () => {
  const id = createTask(fields(), "# T\n", { type: "bug" });
  deleteTask(id, { ctx: ctxFor(["local"]) });
  const ev = lastEvent("task_deleted");
  expect(ev.detail.principal_id).toBe("PRN-0001");
  expect(ev.actor).toBe("agent-a");
});

test("deleteProject records the authenticated principal on its project_deleted event", () => {
  createTask(fields({ project: "gone" }), "# T\n", { type: "bug" });
  deleteProject("gone", ctxFor(["local"]));
  expect(lastEvent("project_deleted").detail.principal_id).toBe("PRN-0001");
});

test("createVerificationRun attributes the run to the request principal, not the process environment", () => {
  process.env.AIQA_ACTOR = "env-actor";
  const id = createTask(fields(), "# T\n", { type: "bug" });
  const run = createVerificationRun(
    id,
    { command: "bun test", exitCode: 0, output: "", commitHash: "", created_at: nowIso() },
    ctxFor(["local"]),
  );
  expect(run.actor).toBe("agent-a");
  const ev = lastEvent("verify");
  expect(ev.actor).toBe("agent-a");
  expect(ev.detail.principal_id).toBe("PRN-0001");
});

test("createRegression records the authenticated principal on its regression_add event", () => {
  const id = createTask(fields(), "# T\n", { type: "bug" });
  createRegression(id, { mode: "manual", command: "", expected: "", title: "smoke", created_at: nowIso() }, null, ctxFor(["local"]));
  expect(lastEvent("regression_add").detail.principal_id).toBe("PRN-0001");
});

test("papercut promote records the authenticated principal on its new and papercut_promoted events", () => {
  const pc = runPapercutAdd({ category: "workflow", message: "flaky thing", project: "p" });
  runPapercutPromote(pc, {}, ctxFor(["*"]));
  expect(lastEvent("new").detail.principal_id).toBe("PRN-0001");
  expect(lastEvent("papercut_promoted").detail.principal_id).toBe("PRN-0001");
});

test("papercut resolve records the authenticated principal on its event", () => {
  const pc = runPapercutAdd({ category: "workflow", message: "flaky thing", project: "p" });
  runPapercutResolve(pc, "fixed", ctxFor(["*"]));
  expect(lastEvent("papercut_resolved").detail.principal_id).toBe("PRN-0001");
});
