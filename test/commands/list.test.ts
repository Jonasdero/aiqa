import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { listTasks } from "../../src/commands/list";
import { runPriority } from "../../src/commands/priority";
import { runDone } from "../../src/commands/done";
import { loadTask, updateTask } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-list-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Bug A", description: "List should include bug A." });
  runNew("feature", { "no-dup-check": true, project: "titan", title: "Feature B", description: "List should include feature B." });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("lists all tasks with no filters", () => {
  const result = listTasks({});
  expect(result.length).toBe(2);
});

test("each listed task includes its title (P2-14)", () => {
  const result = listTasks({ project: "photon" });
  expect(result[0].title).toBe("Bug A");
});

test("filters by project", () => {
  const result = listTasks({ project: "photon" });
  expect(result.length).toBe(1);
  expect(result[0].project).toBe("photon");
});

test("filters by status", () => {
  const result = listTasks({ status: "backlog" });
  expect(result.length).toBe(2);
  const result2 = listTasks({ status: "done" });
  expect(result2.length).toBe(0);
});

test("orders results by priority ascending, then by creation order as a tie-break", () => {
  const first = runNew("bug", { "no-dup-check": true, project: "delta", title: "First", description: "First." });
  const second = runNew("bug", { "no-dup-check": true, project: "delta", title: "Second", description: "Second." });
  runPriority(second, { rank: 1 });

  const result = listTasks({ project: "delta" });
  expect(result.map((t) => t.id)).toEqual([second, first]);
});

// --- AIQA-0132: closed tasks hidden by default -------------------------------------------------

// Moves a task through the full Definition-of-Done pipeline (move -> pass -> done), since `done`
// is a MOVE_FORBIDDEN_TARGET and the store-level gate needs a pass + ticked criteria to succeed.
function markDoneViaPipeline(id: string): void {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("- [ ]", "- [x]"), "comment", {});
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runDone(id);
}
test("list hides done and archived tasks by default (AIQA-0132)", () => {
  const open = runNew("bug", { "no-dup-check": true, project: "photon", title: "Open bug", description: "List default-hide repro." });
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "List default-hide repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Archived bug", description: "List default-hide repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  const ids = listTasks({}).map((t) => t.id);
  expect(ids).toContain(open);
  expect(ids).not.toContain(doneTask);
  expect(ids).not.toContain(archivedTask);
});

test("list --all restores the old full listing incl. done/archived (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "List --all repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Archived bug", description: "List --all repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  const ids = listTasks({ all: true }).map((t) => t.id);
  expect(ids).toContain(doneTask);
  expect(ids).toContain(archivedTask);
});

test("list --status done keeps returning done tasks without --all (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "Explicit status repro." });
  markDoneViaPipeline(doneTask);

  const result = listTasks({ status: "done" });
  expect(result.map((t) => t.id)).toContain(doneTask);
  expect(result.every((t) => t.status === "done")).toBe(true);
});

test("list --json output also excludes closed tasks by default (AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Finished bug", description: "JSON default-hide repro." });
  markDoneViaPipeline(doneTask);
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Open bug", description: "JSON default-hide repro." });

  const tasks = listTasks({ project: "photon" });
  expect(JSON.parse(JSON.stringify(tasks)).map((t: { id: string }) => t.id)).not.toContain(doneTask);
});

test("--status all is a synonym for --all; explicit --status archived works; explicit status wins over --all (Muse P2, AIQA-0132)", () => {
  const doneTask = runNew("bug", { "no-dup-check": true, project: "photon", title: "Done bug", description: "status synonym repro." });
  const archivedTask = runNew("bug", { "no-dup-check": true, project: "titan", title: "Archived bug", description: "status synonym repro." });
  markDoneViaPipeline(doneTask);
  runMove(archivedTask, "archived");

  // 2 seeded open tasks + 1 done + 1 archived.
  expect(listTasks({ status: "all" }).length).toBe(4);
  expect(listTasks({ all: true, status: "all" }).length).toBe(4);
  expect(listTasks({ status: "archived" }).map((t) => t.id)).toEqual([archivedTask]);
  // Explicit status wins over --all: no full listing, just that status verbatim.
  expect(listTasks({ status: "done", all: true }).map((t) => t.id)).toEqual([doneTask]);
});
