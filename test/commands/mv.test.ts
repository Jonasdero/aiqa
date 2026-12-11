import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { localHumanContext } from "../../src/core/context";
import { claimTaskLease } from "../../src/core/leases";
import { runMv } from "../../src/commands/mv";
import { runNew } from "../../src/commands/new";
import { runLink } from "../../src/commands/link";
import { computeCycleTimeStats, createTask, distinctProjects, loadProjectProfile, loadTask } from "../../src/core/store";
import { taskFilePath, type TaskData } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-mv-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newTask(project = "old", extra: Record<string, string | boolean> = {}): string {
  return runNew("bug", { project, title: "t", description: "d", ...extra });
}

test("moves one task to another project, keeping id and status, bumping version, logging history and an event", () => {
  const id = newTask("old");
  const before = loadTask(id).data;
  runMv([id], "new");
  const { data, body } = loadTask(id);
  expect(data.id).toBe(id);
  expect(data.project).toBe("new");
  expect(data.status).toBe(before.status);
  expect(data.version).toBe((before.version ?? 0) + 1);
  expect(body).toMatch(/- \d{4}-\d{2}-\d{2}T[\d:.]+Z: moved from old to new/);
  const ev = getDb().query("SELECT detail FROM events WHERE command='mv' AND task_id=?").get(id) as { detail: string };
  expect(JSON.parse(ev.detail)).toEqual({ from_project: "old", to_project: "new" });
  const projection = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(projection).toContain("project: new");
  expect(projection).toContain("moved from old to new");
});

test("moves several tasks in one call and creates the target project implicitly, without a profile", () => {
  const a = newTask("old");
  const b = newTask("old");
  runMv([a, b], "fresh");
  expect(loadTask(a).data.project).toBe("fresh");
  expect(loadTask(b).data.project).toBe("fresh");
  expect(distinctProjects()).toContain("fresh");
  expect(loadProjectProfile("fresh")).toBeNull();
});

test("a duplicate id in the list is moved once", () => {
  const id = newTask("old");
  runMv([id, id], "new");
  const matches = loadTask(id).body.match(/moved from old to new/g) ?? [];
  expect(matches.length).toBe(1);
});

test("rejects an unknown id and moves nothing, even when other ids in the call are valid", () => {
  const good = newTask("old");
  expect(() => runMv([good, "QA-9999"], "new")).toThrow(/Task not found: QA-9999/);
  expect(loadTask(good).data.project).toBe("old");
});

test("rejects an empty, blank or multi-line target project", () => {
  const id = newTask("old");
  expect(() => runMv([id], "")).toThrow(/--project is required/);
  expect(() => runMv([id], "   ")).toThrow(/--project is required/);
  expect(() => runMv([id], "a\nb")).toThrow();
  expect(loadTask(id).data.project).toBe("old");
});

test("rejects a call with no ids", () => {
  expect(() => runMv([], "new")).toThrow(/Usage: aiqa mv/);
});

test("rejects a move to the project the task is already in, and moves nothing from the same call", () => {
  const same = newTask("old");
  const other = newTask("elsewhere");
  expect(() => runMv([other, same], "old")).toThrow(/already in project old/);
  expect(loadTask(other).data.project).toBe("elsewhere");
});

test("refuses to move a child away from its parent epic", () => {
  const epic = newTask("old", { role: "epic" });
  const child = newTask("old", { parent: epic });
  expect(() => runMv([child], "new")).toThrow(new RegExp(`${child}.*parent ${epic}`));
  expect(loadTask(child).data.project).toBe("old");
});

test("refuses to move an epic away from its children", () => {
  const epic = newTask("old", { role: "epic" });
  const child = newTask("old", { parent: epic });
  expect(() => runMv([epic], "new")).toThrow(new RegExp(`${epic}.*child ${child}`));
  expect(loadTask(epic).data.project).toBe("old");
});

test("moves an epic together with its children when all are listed", () => {
  const epic = newTask("old", { role: "epic" });
  const child = newTask("old", { parent: epic });
  runMv([epic, child], "new");
  expect(loadTask(epic).data.project).toBe("new");
  expect(loadTask(child).data.project).toBe("new");
  expect(loadTask(child).data.parent_id).toBe(epic);
});

test("allows moving a child when its parent already sits in the target project", () => {
  const epic = newTask("old", { role: "epic" });
  const child = newTask("old", { parent: epic });
  runMv([epic, child], "new");
  const second = newTask("old", { parent: epic });
  expect(() => runMv([second], "new")).not.toThrow();
  expect(loadTask(second).data.project).toBe("new");
});

test("keeps non-hierarchy links (related-to) untouched across projects", () => {
  const a = newTask("old");
  const b = newTask("old");
  runLink(a, { relatedId: b });
  runMv([a], "new");
  expect(loadTask(a).data.project).toBe("new");
  expect(loadTask(b).data.project).toBe("old");
});

test("refuses to move a task while another principal holds an active lease", () => {
  const id = newTask("old");
  claimTaskLease(getDb(), id, localHumanContext());
  expect(() => runMv([id], "new")).toThrow(/leased/);
  expect(loadTask(id).data.project).toBe("old");
});

test("allows the lease owner to move the task by presenting the lease token", () => {
  const id = newTask("old");
  const { rawToken } = claimTaskLease(getDb(), id, localHumanContext());
  runMv([id], "new", { leaseToken: rawToken });
  expect(loadTask(id).data.project).toBe("new");
});

test("a project move keeps the time-in-status replay intact", () => {
  const at = "2026-01-01T00:00:00.000Z";
  const fields: Omit<TaskData, "id"> = {
    type: "bug", project: "web", status: "done", risk: "medium", priority: 100, repo: "", branch: "",
    commit: "", pr: "", linear_id: "", github_issue: "", regression_required: "false", created_at: at, updated_at: at,
  };
  const history = [
    "2026-01-01T05:00:00.000Z: done",
    "2026-01-01T02:00:00.000Z: moved from web to site",
    "2026-01-01T01:00:00.000Z: moved to in_progress",
    "2026-01-01T00:00:00.000Z: created",
  ];
  createTask(fields, `# T\n\n## History\n${history.map((l) => `- ${l}`).join("\n")}\n`, { type: "bug" });
  const [task] = computeCycleTimeStats().perTask;
  const inProgress = task.byStatus.find(([s]) => s === "in_progress");
  expect(inProgress?.[1]).toBe(4 * 60 * 60 * 1000);
});

test("dry run validates and reports the plan without changing anything", () => {
  const id = newTask("old");
  expect(runMv([id], "new", { dryRun: true })).toEqual([{ id, from: "old" }]);
  expect(loadTask(id).data.project).toBe("old");
  expect(() => runMv([id], "old", { dryRun: true })).toThrow(/already in project old/);
});

async function cli(...args: string[]): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn(["bun", "src/cli.ts", ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } });
  const code = await proc.exited;
  return { code, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
}

test("cli: mv without --yes is a dry run, with --yes it moves several ids", async () => {
  const a = newTask("old");
  const b = newTask("old");
  const dry = await cli("mv", a, b, "--project", "new");
  expect(dry.code).toBe(0);
  expect(dry.out).toContain(`Would move ${a}, ${b} from old to new`);
  expect(loadTask(a).data.project).toBe("old");
  const real = await cli("mv", a, b, "--project", "new", "--yes");
  expect(real.code).toBe(0);
  expect(real.out).toContain(`${a}: old -> new`);
  expect(loadTask(a).data.project).toBe("new");
  expect(loadTask(b).data.project).toBe("new");
});

test("cli: mv reports a clear error and exits 1 when --project is missing or the id is unknown", async () => {
  const id = newTask("old");
  const noProject = await cli("mv", id, "--yes");
  expect(noProject.code).toBe(1);
  expect(noProject.err).toContain("--project is required");
  const unknown = await cli("mv", "QA-9999", "--project", "new", "--yes");
  expect(unknown.code).toBe(1);
  expect(unknown.err).toContain("Task not found: QA-9999");
});

test("cli: mv appears in --help", async () => {
  const help = await cli("mv", "--help");
  expect(help.out).toContain("aiqa mv <id>");
});
