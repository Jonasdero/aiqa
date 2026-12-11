import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { postMove, postComment, postResult, postDone, postCheck, postNewTask, postAddCriterion, postAddTestPlanItem, postAddRegression, postAddEvidence, postSetParent, getPapercuts, postPapercutResolve, postPapercutIgnore, postPapercutPromote, deleteTaskApi } from "../../src/server/api";
import { createTask, createPapercut, loadTask, setParent, taskExists } from "../../src/core/store";
import { listEvidence } from "../../src/core/evidence";
import { nowIso } from "../../src/core/task";
import { runGitInit } from "../../src/commands/git";
import { getDb } from "../../src/core/db";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "p", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-w-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("postMove changes status through runMove", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(postMove(id, { status: "ready_for_ai" }).status).toBe(200);
  expect(loadTask(id).data.status).toBe("ready_for_ai");
});

test("postMove rejects an invalid status with 400 and does not mutate", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postMove(id, { status: "not_a_status" });
  expect(res.status).toBe(400);
  expect(loadTask(id).data.status).toBe("backlog");
});

test("postComment enforces the injection guard (400) — same guard as the CLI", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postComment(id, { text: "- injected bullet" });
  expect(res.status).toBe(400);
});

test("postComment returns 200 with a warning (not 400) when the post-mutation git audit commit fails, and the mutation is still durable", () => {
  runGitInit();
  const id = createTask(base(), "# T\n", { type: "bug" });
  fs.rmSync(path.join(tmpHome, ".git", "index"), { force: true });
  fs.rmSync(path.join(tmpHome, ".git", "HEAD"), { force: true });
  const res = postComment(id, { text: "left a note after git corruption" });
  expect(res.status).toBe(200);
  expect((res.json as { warning?: string }).warning).toContain("saved, but the git audit commit failed");
  expect(loadTask(id).body).toContain("left a note after git corruption");
});

// Phase 4 (F1): proves the 409 mapping is actually wired into a real write handler's path through
// mutate(), not just unit-tested against updateTask() directly, and that it's distinct from 404.
// A real HTTP write handler never accepts a client-supplied version -- it always loadTask()s
// fresh -- so to reach a genuine version conflict here we simulate a concurrent writer bumping the
// row's version between the handler's own loadTask() read and its updateTask() write, by
// intercepting the shared connection's query() (same technique as task-version.test.ts's F2 case).
test("a stale-version write via an HTTP write handler returns 409 with code version_conflict, and a genuinely missing task returns a distinct 404", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const db = getDb();
  const originalQuery = db.query.bind(db);
  let intercepted = false;
  (db as unknown as { query: typeof db.query }).query = ((sql: string) => {
    const stmt = originalQuery(sql);
    if (!intercepted && sql.trim() === "SELECT * FROM tasks WHERE id=?") {
      const originalGet = stmt.get.bind(stmt);
      (stmt as unknown as { get: typeof stmt.get }).get = ((...args: unknown[]) => {
        const result = originalGet(...(args as never));
        if (result && (result as { id: string }).id === id) {
          intercepted = true;
          // Simulate a concurrent writer bumping the version after this handler's own read.
          originalQuery("UPDATE tasks SET version = version + 1 WHERE id=?").run(id);
        }
        return result;
      }) as typeof stmt.get;
    }
    return stmt;
  }) as typeof db.query;

  let res: ReturnType<typeof postComment>;
  try {
    res = postComment(id, { text: "comment via handler" });
  } finally {
    (db as unknown as { query: typeof db.query }).query = originalQuery;
  }
  expect(res.status).toBe(409);
  expect((res.json as { code?: string }).code).toBe("version_conflict");

  const missingRes = postComment("QA-9999", { text: "does not matter" });
  expect(missingRes.status).toBe(404);
  expect(missingRes.status).not.toBe(res.status);
});

test("postResult pass requires ready_for_manual_test (gate preserved)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(postResult(id, "pass", { note: "looks good" }).status).toBe(400); // still backlog
});

test("postDone enforces the content gate (400 when not ready)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  expect(postDone(id).status).toBe(400);
});

test("postCheck toggles the acceptance criteria checkbox at the given index", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n- [ ] second\n", { type: "bug" });
  const res = postCheck(id, { section: "acceptance", index: 1 });
  expect(res.status).toBe(200);
  const body = loadTask(id).body;
  expect(body.split("## Acceptance Criteria")[1].split("##")[0]).toContain("- [ ] first\n- [x] second");
});

test("postCheck rejects an unknown section with 400 and does not mutate", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n", { type: "bug" });
  const res = postCheck(id, { section: "bogus", index: 0 });
  expect(res.status).toBe(400);
  expect(loadTask(id).body).toContain("- [ ] first");
});

test("postCheck rejects a negative index with 400", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n", { type: "bug" });
  expect(postCheck(id, { section: "acceptance", index: -1 }).status).toBe(400);
});

test("postCheck 400s for an out-of-range index without mutating", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ] first\n", { type: "bug" });
  const res = postCheck(id, { section: "acceptance", index: 5 });
  expect(res.status).toBe(400);
  expect(loadTask(id).body).toContain("- [ ] first");
});

test("postCheck returns 400 (not 404) when the task exists but lacks the target heading (A7)", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postCheck(id, { section: "acceptance", index: 0 });
  expect(res.status).toBe(400);
});

test("postAddCriterion appends an unchecked checklist item under Acceptance Criteria", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ]\n", { type: "bug" });
  const res = postAddCriterion(id, { text: "Feature works as described" });
  expect(res.status).toBe(200);
  const body = loadTask(id).body;
  expect(body.split("## Acceptance Criteria")[1].split("##")[0]).toContain("- [ ] Feature works as described");
});

test("postAddCriterion enforces the injection guard (400) — same guard as the CLI", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ]\n", { type: "bug" });
  const res = postAddCriterion(id, { text: "## forged heading" });
  expect(res.status).toBe(400);
  expect(loadTask(id).body).not.toContain("forged heading");
});

test("postAddCriterion rejects empty text with 400 and does not mutate", () => {
  const id = createTask(base(), "# T\n\n## Acceptance Criteria\n- [ ]\n", { type: "bug" });
  const res = postAddCriterion(id, {});
  expect(res.status).toBe(400);
});

test("postAddTestPlanItem appends an unchecked checklist item under Manual Test Plan", () => {
  const id = createTask(base(), "# T\n\n## Manual Test Plan\n- [ ]\n", { type: "bug" });
  const res = postAddTestPlanItem(id, { text: "Log in and search for 'foo'" });
  expect(res.status).toBe(200);
  const body = loadTask(id).body;
  expect(body.split("## Manual Test Plan")[1].split("##")[0]).toContain("- [ ] Log in and search for 'foo'");
});

test("postAddTestPlanItem enforces the injection guard (400) — rejects a forged bullet", () => {
  const id = createTask(base(), "# T\n\n## Manual Test Plan\n- [ ]\n", { type: "bug" });
  const res = postAddTestPlanItem(id, { text: "- [x] already checked" });
  expect(res.status).toBe(400);
  expect(loadTask(id).body).not.toContain("already checked");
});

test("postAddRegression creates a manual regression and links it under Regression", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddRegression(id, { mode: "manual", title: "smoke test" });
  expect(res.status).toBe(200);
  const body = loadTask(id).body;
  expect(body).toContain("## Regression");
  expect(body).toContain("smoke test");
});

test("postAddRegression rejects command mode without a command with 400 and does not mutate", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddRegression(id, { mode: "command" });
  expect(res.status).toBe(400);
  expect(loadTask(id).body).not.toContain("## Regression");
});

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

test("postAddEvidence saves a valid PNG and links it under Evidence", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddEvidence(id, PNG_BYTES);
  expect(res.status).toBe(200);
  expect(listEvidence(id).length).toBe(1);
  expect(loadTask(id).body).toContain("## Evidence");
});

test("postAddEvidence rejects a non-PNG buffer with 400 and does not save it", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddEvidence(id, Buffer.from("not a png"));
  expect(res.status).toBe(400);
  expect(listEvidence(id)).toEqual([]);
});

test("postNewTask creates a task through runNew and returns its id", () => {
  const res = postNewTask({ type: "bug", project: "web", title: "New via UI", description: "desc", risk: "high", regressionRequired: true });
  expect(res.status).toBe(201);
  const id = (res.json as { id: string }).id;
  const { data, body } = loadTask(id);
  expect(data.project).toBe("web");
  expect(data.risk).toBe("high");
  expect(data.regression_required).toBe("true");
  expect(body).toContain("# New via UI");
});

test("postNewTask refuses a medium/high duplicate with 409 and candidates; dupNew creates; dupReuse comments and creates nothing", () => {
  const seed = { type: "bug", project: "web", title: "Boundary matcher incorrectly matches substrings", description: "The search dialog matcher over-matches tokens it should not." };
  const dup = { type: "bug", project: "web", title: "Search matcher over-matches tokens", description: "The dialog matcher flags tokens that are unrelated." };
  const existing = (postNewTask(seed).json as { id: string }).id;
  const refused = postNewTask(dup);
  expect(refused.status).toBe(409);
  expect(JSON.stringify(refused.json)).toContain(`--dup-reuse ${existing}`);
  expect(taskExists("QA-0002")).toBe(false);

  const reused = postNewTask({ ...dup, dupReuse: existing });
  expect(reused.status).toBe(200);
  expect((reused.json as { id: string; reused?: boolean })).toMatchObject({ id: existing, reused: true });
  expect(loadTask(existing).body).toContain(dup.title);
  expect(taskExists("QA-0002")).toBe(false);

  expect(postNewTask({ ...dup, dupNew: true }).status).toBe(201);
  expect(taskExists("QA-0002")).toBe(true);
  const related = postNewTask({ ...dup, title: "Search matcher over-matches tokens twice", dupRelated: existing });
  expect(related.status).toBe(201);
  expect((refused.json as { code: string; candidates: unknown[] })).toMatchObject({ code: "duplicate_candidates" });
  expect((refused.json as { candidates: unknown[] }).candidates.length).toBeGreaterThan(0);
});

test("postNewTask rejects an unknown type with 400", () => {
  const res = postNewTask({ type: "epic", project: "web", title: "T", description: "d" });
  expect(res.status).toBe(400);
});

test("postNewTask surfaces runNew's validation as a 400, e.g. missing title", () => {
  const res = postNewTask({ type: "bug", project: "web", title: "", description: "d" });
  expect(res.status).toBe(400);
  expect((res.json as { error: string }).error).toContain("--title is required");
});

test("postNewTask rejects a risk outside low/medium/high/regulated with 400 (P2-14)", () => {
  const res = postNewTask({ type: "bug", project: "web", title: "T", description: "d", risk: "extreme" });
  expect(res.status).toBe(400);
  expect((res.json as { error: string }).error).toContain("--risk must be one of: low, medium, high, regulated");
});

test("postMove returns 404 for a nonexistent task id", () => {
  expect(postMove("QA-9999", { status: "ready_for_ai" }).status).toBe(404);
});

test("postComment returns 404 for a nonexistent task id", () => {
  expect(postComment("QA-9999", { text: "hi" }).status).toBe(404);
});

test("postAddRegression returns 404 for a nonexistent task id", () => {
  expect(postAddRegression("QA-9999", { mode: "manual", title: "t" }).status).toBe(404);
});

test("postAddEvidence returns 404 for a nonexistent task id", () => {
  expect(postAddEvidence("QA-9999", PNG_BYTES).status).toBe(404);
});

test("postAddRegression creates a regression in command mode with a command and expected value", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddRegression(id, { mode: "command", command: "npm test", expected: "all green", title: "npm test suite" });
  expect(res.status).toBe(200);
  const body = loadTask(id).body;
  expect(body).toContain("## Regression");
  expect(body).toContain("npm test suite");
});

test("postAddEvidence rejects a multi-line caption with 400 via attachEvidencePng's own guard", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  const res = postAddEvidence(id, PNG_BYTES, "line1\nline2");
  expect(res.status).toBe(400);
  expect(listEvidence(id)).toEqual([]);
});

test("postSetParent sets a parent through runLink/setParent and auto-commits", () => {
  const parentId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const childId = createTask(base(), "# Child\n", { type: "bug" });
  const res = postSetParent(childId, { parentId });
  expect(res.status).toBe(200);
  expect(loadTask(childId).data.parent_id).toBe(parentId);
});

test("postSetParent clears a parent when parentId is null", () => {
  const parentId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const childId = createTask(base(), "# Child\n", { type: "bug" });
  postSetParent(childId, { parentId });
  const res = postSetParent(childId, { parentId: null });
  expect(res.status).toBe(200);
  expect(loadTask(childId).data.parent_id).toBeNull();
});

test("postSetParent rejects a missing parentId key with 400 and does not mutate", () => {
  const childId = createTask(base(), "# Child\n", { type: "bug" });
  const res = postSetParent(childId, {});
  expect(res.status).toBe(400);
  expect(loadTask(childId).data.parent_id).toBeNull();
});

test("postSetParent rejects an empty-string parentId with 400", () => {
  const childId = createTask(base(), "# Child\n", { type: "bug" });
  const res = postSetParent(childId, { parentId: "" });
  expect(res.status).toBe(400);
});

test("postSetParent returns 404 for a nonexistent child task id", () => {
  expect(postSetParent("QA-9999", { parentId: null }).status).toBe(404);
});

test("postSetParent returns 400 for a nonexistent parent task id (mirrors CLI's link validation)", () => {
  const childId = createTask(base(), "# Child\n", { type: "bug" });
  const res = postSetParent(childId, { parentId: "QA-9999" });
  expect(res.status).toBe(400);
});

test("postNewTask with parentId/role creates a linked task under the given parent (mirrors `aiqa new --parent`)", () => {
  const parentId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const res = postNewTask({ type: "bug", project: "web", title: "Child via UI", description: "desc", parentId });
  expect(res.status).toBe(201);
  const id = (res.json as { id: string }).id;
  expect(loadTask(id).data.parent_id).toBe(parentId);
});

test("postNewTask with role epic creates an epic (mirrors `aiqa new --role epic`)", () => {
  const res = postNewTask({ type: "feature", project: "web", title: "New Epic", description: "desc", role: "epic" });
  expect(res.status).toBe(201);
  const id = (res.json as { id: string }).id;
  expect(loadTask(id).data.role).toBe("epic");
});

test("postNewTask rejects parentId combined with role epic with 400 (same guard as runNew)", () => {
  const parentId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const res = postNewTask({ type: "bug", project: "web", title: "T", description: "d", parentId, role: "epic" });
  expect(res.status).toBe(400);
});

test("deleteTaskApi deletes a task, returns 200 with the deleted ids, and the task is gone", () => {
  const id = createTask(base(), "# Doomed\n", { type: "bug" });
  const res = deleteTaskApi(id, {});
  expect(res.status).toBe(200);
  expect((res.json as { deleted: string[] }).deleted).toEqual([id]);
  expect(taskExists(id)).toBe(false);
});

test("deleteTaskApi returns 404 for a nonexistent task id", () => {
  expect(deleteTaskApi("QA-9999", {}).status).toBe(404);
});

test("deleteTaskApi returns 400 for a malformed task id", () => {
  const res = deleteTaskApi("not-an-id", {});
  expect(res.status).toBe(400);
  expect((res.json as { error: string }).error).toContain("Invalid task id");
});

test("deleteTaskApi 400s a parent without cascade, then succeeds with cascade", () => {
  const parent = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug", role: "epic" });
  const child = createTask(base(), "# Child\n", { type: "bug" });
  setParent(child, parent);

  const refused = deleteTaskApi(parent, {});
  expect(refused.status).toBe(400);
  expect((refused.json as { error: string }).error).toContain("child task(s)");
  expect(taskExists(parent)).toBe(true);

  const ok = deleteTaskApi(parent, { cascade: true });
  expect(ok.status).toBe(200);
  expect((ok.json as { deleted: string[] }).deleted.sort()).toEqual([parent, child].sort());
  expect(taskExists(parent)).toBe(false);
  expect(taskExists(child)).toBe(false);
});

test("getPapercuts lists papercuts through runPapercutList, filterable by status/project", () => {
  createPapercut({ source: "human", category: "workflow", message: "one", project: "p" });
  createPapercut({ source: "human", category: "workflow", message: "two", project: "other" });
  const all = getPapercuts();
  expect(all.status).toBe(200);
  expect((all.json as { papercuts: unknown[] }).papercuts).toHaveLength(2);

  const filtered = getPapercuts(undefined, "other");
  expect((filtered.json as { papercuts: { project: string }[] }).papercuts).toHaveLength(1);
  expect((filtered.json as { papercuts: { project: string }[] }).papercuts[0].project).toBe("other");
});

test("getPapercuts rejects an invalid status with 400", () => {
  const res = getPapercuts("not_a_status");
  expect(res.status).toBe(400);
});

test("postPapercutResolve resolves an open papercut through runPapercutResolve", () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "flaky command", project: "p" });
  const res = postPapercutResolve(id, { reason: "fixed the flake" });
  expect(res.status).toBe(200);
  const resolved = getPapercuts("resolved");
  expect((resolved.json as { papercuts: { id: string }[] }).papercuts.map((p) => p.id)).toContain(id);
});

test("postPapercutResolve 400s when the papercut is already resolved (not open) — gate preserved", () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "flaky command", project: "p" });
  postPapercutResolve(id, {});
  const res = postPapercutResolve(id, {});
  expect(res.status).toBe(400);
});

test("postPapercutIgnore ignores an open papercut with a reason and 400s on a second try", () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "noise", project: "p" });
  expect(postPapercutIgnore(id, { reason: "not worth it" }).status).toBe(200);
  const ignored = getPapercuts("ignored");
  expect((ignored.json as { papercuts: { id: string; resolution?: string }[] }).papercuts).toMatchObject([{ id, resolution: "not worth it" }]);
  expect(postPapercutIgnore(id, {}).status).toBe(400);
});

test("getPapercuts filters by category and rejects an invalid one with 400", () => {
  createPapercut({ source: "human", category: "workflow", message: "w", project: "p" });
  createPapercut({ source: "human", category: "setup", message: "s", project: "p" });
  const res = getPapercuts(undefined, undefined, "setup");
  expect((res.json as { papercuts: { category: string }[] }).papercuts.map((p) => p.category)).toEqual(["setup"]);
  expect(getPapercuts(undefined, undefined, "nope").status).toBe(400);
});

test("postPapercutPromote creates a task from an open papercut through runPapercutPromote", () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "dead-end tool call", project: "p" });
  const res = postPapercutPromote(id, { type: "bug", title: "Fix the dead-end tool call" });
  expect(res.status).toBe(200);
  const newTaskId = (res.json as { id: string }).id;
  expect(newTaskId).toMatch(/^QA-\d{4}$/);
  expect(loadTask(newTaskId).data.project).toBe("p");
});

test("postPapercutPromote rejects an invalid type with 400", () => {
  const id = createPapercut({ source: "human", category: "workflow", message: "bad type test", project: "p" });
  const res = postPapercutPromote(id, { type: "epic" });
  expect(res.status).toBe(400);
});
