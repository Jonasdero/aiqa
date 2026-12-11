import { test, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { getBoard, getTask, getSearch, getStats, getEvidence } from "../../src/server/api";
import { createTask, createPapercut, updatePapercutStatus, setParent } from "../../src/core/store";
import { evidenceTaskDir } from "../../src/core/paths";
import { nowIso } from "../../src/core/task";
import { PAPERCUT_NUDGE_THRESHOLD } from "../../src/core/papercut";

let tmpHome: string;
function base() { const at = nowIso(); return { type: "bug" as const, project: "photon", status: "backlog", risk: "med",
  priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
  regression_required: "false", created_at: at, updated_at: at }; }
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("getBoard groups tasks into non-empty status columns", () => {
  createTask(base(), "# One\n", { type: "bug" });
  const res = getBoard();
  expect(res.status).toBe(200);
  const cols = (res.json as { columns: { status: string; tasks: unknown[] }[] }).columns;
  expect(cols.find((c) => c.status === "backlog")!.tasks).toHaveLength(1);
  expect(cols.some((c) => c.status === "done")).toBe(false); // empty columns omitted
});

test("getBoard filters columns by project but always lists every project as an option", () => {
  createTask(base(), "# Photon one\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Web one\n", { type: "bug" });
  const filtered = getBoard("web");
  const json = filtered.json as { columns: { tasks: { project: string }[] }[]; projects: string[] };
  expect(json.columns.flatMap((c) => c.tasks)).toHaveLength(1);
  expect(json.columns.flatMap((c) => c.tasks)[0].project).toBe("web");
  expect(json.projects.sort()).toEqual(["photon", "web"]); // unfiltered, regardless of the applied filter
});

test("getBoard with a project filter queries only that project's rows for columns (task ids match exactly)", () => {
  const photonId = createTask(base(), "# Photon one\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Web one\n", { type: "bug" });
  const filtered = getBoard("photon");
  const json = filtered.json as { columns: { tasks: { id: string }[] }[] };
  expect(json.columns.flatMap((c) => c.tasks).map((t) => t.id)).toEqual([photonId]);
});

test("getBoard with a project filter never issues an unfiltered per-project-body scan (only DISTINCT project + the filtered taskSummaries query touch the tasks table)", () => {
  createTask(base(), "# Photon one\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Web one\n", { type: "bug" });
  const queries: string[] = [];
  const originalQuery = Database.prototype.query;
  (Database.prototype as unknown as { query: (sql: string) => unknown }).query = function (sql: string) {
    queries.push(sql);
    return originalQuery.call(this, sql);
  };
  try {
    getBoard("web");
  } finally {
    Database.prototype.query = originalQuery;
  }
  // Every SELECT against `tasks` that scans the whole table (no WHERE) must be the cheap,
  // no-body DISTINCT-project listing -- never a `SELECT *`/body-bearing scan of every project.
  const unfilteredTaskScans = queries.filter((q) => /FROM tasks(?!.*WHERE)/i.test(q) && !/DISTINCT project/i.test(q));
  expect(unfilteredTaskScans).toEqual([]);
});

test("getBoard with no project filter behaves identically to before (statuses/columns/auditEnabled/projects/openPapercutCount shape)", () => {
  createTask(base(), "# Photon one\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Web one\n", { type: "bug" });
  const res = getBoard();
  expect(res.status).toBe(200);
  const json = res.json as {
    statuses: string[]; columns: { status: string; tasks: unknown[] }[];
    auditEnabled: boolean; projects: string[]; openPapercutCount: number;
  };
  expect(Object.keys(json).sort()).toEqual(["auditEnabled", "columns", "openPapercutCount", "projects", "statuses"]);
  expect(json.projects.sort()).toEqual(["photon", "web"]);
  expect(json.columns.flatMap((c) => c.tasks)).toHaveLength(2);
  expect(json.openPapercutCount).toBe(0);
});

test("getBoard reports the open-papercut count, scoped to the requested project", () => {
  createPapercut({ source: "human", category: "workflow", message: "photon papercut", project: "photon" });
  createPapercut({ source: "human", category: "workflow", message: "web papercut", project: "web" });
  const all = getBoard();
  expect((all.json as { openPapercutCount: number }).openPapercutCount).toBe(2);
  const filtered = getBoard("web");
  expect((filtered.json as { openPapercutCount: number }).openPapercutCount).toBe(1);
});

test("getBoard's openPapercutCount only counts open papercuts, not resolved/ignored/promoted ones", () => {
  createPapercut({ source: "human", category: "workflow", message: "still open", project: "photon" });
  const resolvedId = createPapercut({ source: "human", category: "workflow", message: "already handled", project: "photon" });
  updatePapercutStatus(resolvedId, "resolved", {});
  const res = getBoard();
  expect((res.json as { openPapercutCount: number }).openPapercutCount).toBe(1);
});

test("getBoard's openPapercutCount can exceed the nudge threshold (sanity for the UI badge condition)", () => {
  for (let i = 0; i < PAPERCUT_NUDGE_THRESHOLD + 1; i++) {
    createPapercut({ source: "human", category: "workflow", message: `distinct papercut ${i}`, project: "photon" });
  }
  const res = getBoard();
  expect((res.json as { openPapercutCount: number }).openPapercutCount).toBe(PAPERCUT_NUDGE_THRESHOLD + 1);
});

test("getTask returns data, title, evidence and regressions; 404 for unknown", () => {
  const id = createTask(base(), "# Titled\n\n## Context\nx\n", { type: "bug" });
  const ok = getTask(id);
  expect(ok.status).toBe(200);
  expect((ok.json as { title: string }).title).toBe("Titled");
  expect((ok.json as { evidence: string[] }).evidence).toEqual([]);
  expect(getTask("QA-9999").status).toBe(404);
});

test("getTask returns null parent/empty children for a task with no hierarchy links", () => {
  const id = createTask(base(), "# Standalone\n", { type: "bug" });
  const res = getTask(id);
  expect(res.status).toBe(200);
  const json = res.json as { parent: unknown; children: unknown[] };
  expect(json.parent).toBeNull();
  expect(json.children).toEqual([]);
});

test("getTask includes parent for a child task, and children (with progress reflected via status) for an epic", () => {
  const epicId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug" });
  const child1 = createTask({ ...base(), parent_id: epicId }, "# Child one\n", { type: "bug" });
  const child2 = createTask({ ...base(), parent_id: epicId, status: "done" }, "# Child two\n", { type: "bug" });

  const childRes = getTask(child1);
  expect(childRes.status).toBe(200);
  const childJson = childRes.json as { parent: { id: string; title: string; status: string } | null };
  expect(childJson.parent).toEqual({ id: epicId, title: "Epic", status: "backlog" });

  const epicRes = getTask(epicId);
  expect(epicRes.status).toBe(200);
  const epicJson = epicRes.json as { children: { id: string; title: string; status: string }[] };
  expect(epicJson.children).toHaveLength(2);
  expect(epicJson.children.map((c) => c.id).sort()).toEqual([child1, child2].sort());
  expect(epicJson.children.find((c) => c.id === child2)!.status).toBe("done");
});

test("getBoard task summaries include parent_id and childProgress, computed without a per-task query", () => {
  const epicId = createTask({ ...base(), role: "epic" }, "# Epic\n", { type: "bug" });
  const child1 = createTask({ ...base(), parent_id: epicId }, "# Child one\n", { type: "bug" });
  createTask({ ...base(), parent_id: epicId, status: "done" }, "# Child two\n", { type: "bug" });

  const res = getBoard();
  const json = res.json as {
    columns: { tasks: { id: string; parent_id: string | null; childProgress: { done: number; total: number } | null }[] }[];
  };
  const all = json.columns.flatMap((c) => c.tasks);
  const epic = all.find((t) => t.id === epicId)!;
  const child = all.find((t) => t.id === child1)!;

  expect(epic.childProgress).toEqual({ done: 1, total: 2 });
  expect(child.parent_id).toBe(epicId);
  expect(child.childProgress).toBeNull(); // leaf task has no children of its own
});

test("getSearch returns matching summaries", () => {
  createTask(base(), "# Findable widget\n", { type: "bug" });
  const res = getSearch("widget");
  expect((res.json as { results: unknown[] }).results).toHaveLength(1);
});

test("getSearch honors an optional project filter", () => {
  createTask(base(), "# Findable widget\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Findable widget too\n", { type: "bug" });
  expect((getSearch("widget").json as { results: unknown[] }).results).toHaveLength(2);
  expect((getSearch("widget", "web").json as { results: unknown[] }).results).toHaveLength(1);
});

test("getSearch returns correct titles and every existing TaskSummary-shaped field on each result", () => {
  const id = createTask({ ...base(), role: "epic" }, "# Findable widget\nsome body text\n", { type: "bug" });
  const childId = createTask(base(), "# child\n", { type: "bug" });
  setParent(childId, id);
  const res = getSearch("widget");
  const [result] = (res.json as { results: Record<string, unknown>[] }).results;
  expect(result!.title).toBe("Findable widget");
  expect(result!.id).toBe(id);
  expect(result!.status).toBe("backlog");
  expect(result!.project).toBe("photon");
  expect(result!.childProgress).toEqual({ done: 0, total: 1 });
  expect(result!.blocked).toBe(false);
});

test("getSearch includes a bounded snippet centered on the matched term when the body contains it", () => {
  const longFiller = "x".repeat(300);
  createTask(base(), `# Findable widget\n${longFiller} the-needle-term ${longFiller}\n`, { type: "bug" });
  const res = getSearch("the-needle-term");
  const [result] = (res.json as { results: { snippet?: string }[] }).results;
  expect(result!.snippet).toBeDefined();
  expect(result!.snippet!.toLowerCase()).toContain("the-needle-term");
  // Bounded: meaningfully shorter than the ~600+ char body it was extracted from.
  expect(result!.snippet!.length).toBeLessThan(200);
});

test("getSearch omits (or falls back on) the snippet field when the match was on project, not body", () => {
  createTask({ ...base(), project: "findableproj" }, "# Title\nno match here\n", { type: "bug" });
  const res = getSearch("findableproj");
  const [result] = (res.json as { results: { snippet?: string }[] }).results;
  expect(result!.snippet).toBeUndefined();
});

test("getSearch does not fetch every task's body (no unfiltered SELECT * FROM tasks scan)", () => {
  createTask(base(), "# Findable widget\nbody text\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# Other task\nother body\n", { type: "bug" });
  const queries: string[] = [];
  const originalQuery = Database.prototype.query;
  (Database.prototype as unknown as { query: (sql: string) => unknown }).query = function (sql: string) {
    queries.push(sql);
    return originalQuery.call(this, sql);
  };
  try {
    getSearch("widget");
  } finally {
    Database.prototype.query = originalQuery;
  }
  const unfilteredBodyScans = queries.filter((q) => /^SELECT \* FROM tasks$/i.test(q.trim()));
  expect(unfilteredBodyScans).toEqual([]);
});

test("getStats returns totals", () => {
  createTask(base(), "# S\n", { type: "bug" });
  expect((getStats().json as { total: number }).total).toBe(1);
});

test("getStats honors an optional project filter", () => {
  createTask(base(), "# S1\n", { type: "bug" });
  createTask({ ...base(), project: "web" }, "# S2\n", { type: "bug" });
  expect((getStats().json as { total: number }).total).toBe(2);
  expect((getStats("web").json as { total: number }).total).toBe(1);
});

test("getEvidence serves png bytes and blocks traversal via BOTH file and id", () => {
  const id = createTask(base(), "# E\n", { type: "bug" });
  const dir = evidenceTaskDir(id); fs.mkdirSync(dir, { recursive: true });
  // Real evidence files are named evidence-0001.png (padStart(4)), not evidence-1.png — see saveEvidencePng.
  fs.writeFileSync(path.join(dir, "evidence-0001.png"), Buffer.from([0x89, 0x50]));
  const ok = getEvidence(id, "evidence-0001.png");
  expect(ok.status).toBe(200);
  expect(ok.contentType).toBe("image/png");
  // filename traversal / non-matching filename → 400
  expect(getEvidence(id, "../../aiqa.sqlite").status).toBe(400);
  expect(getEvidence(id, "evidence-1.png").status).toBe(400); // wrong shape (unpadded) is rejected
  // id traversal: a crafted task-id segment must be rejected before it is joined into a path
  expect(getEvidence("../..", "evidence-0001.png").status).toBe(400);
  expect(getEvidence("QA-0001/../../..", "evidence-0001.png").status).toBe(400);
  expect(getEvidence("..", "aiqa.sqlite").status).toBe(400);
  // valid, matching, but absent → 404
  expect(getEvidence(id, "evidence-0002.png").status).toBe(404);
});
