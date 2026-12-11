import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { runNew } from "../../src/commands/new";
import { searchTasks, computeStats, loadTask, updateTask } from "../../src/core/store";
import { runSearch } from "../../src/commands/search";
import { runRegressionAdd } from "../../src/commands/regression";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runDone } from "../../src/commands/done";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-search-")); process.env.AIQA_HOME = tmpHome; fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true }); });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("search matches title, body, and project case-insensitively", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "Boundary matcher", description: "matches PROD-12" });
  runNew("feature", { "no-dup-check": true, project: "titan", title: "Other", description: "unrelated" });
  expect(searchTasks("boundary").map((t) => t.id)).toEqual([a]);
  expect(searchTasks("prod-12").map((t) => t.id)).toEqual([a]);
  expect(searchTasks("photon").map((t) => t.id)).toEqual([a]);
});

test("search rejects an empty term", () => {
  expect(() => searchTasks("   ")).toThrow("Search term is required");
});

test("stats counts tasks by status and project", () => {
  runNew("bug", { "no-dup-check": true, project: "photon", title: "a", description: "d" });
  runNew("bug", { "no-dup-check": true, project: "photon", title: "b", description: "d" });
  const s = computeStats();
  expect(s.total).toBe(2);
  expect(s.byProject).toEqual([["photon", 2]]);
  expect(s.byStatus.find(([st]) => st === "backlog")?.[1]).toBe(2);
});

test("search escapes SQL LIKE wildcards so a literal % or _ doesn't match every task (P1-8)", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "Progress", description: "100% done" });
  runNew("bug", { "no-dup-check": true, project: "photon", title: "Other", description: "unrelated task body" });
  expect(searchTasks("100%").map((t) => t.id)).toEqual([a]);
  // a literal "%" is a wildcard match, but since it's escaped it must only match the task that
  // actually contains a literal "%" character, not the whole table.
  expect(searchTasks("%").map((t) => t.id)).toEqual([a]);
  expect(searchTasks("_").map((t) => t.id)).toEqual([]);
});

test("search --project scopes results to one project", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "Boundary matcher", description: "matches PROD-12" });
  runNew("bug", { "no-dup-check": true, project: "titan", title: "Boundary matcher too", description: "also matches" });
  expect(searchTasks("boundary", { project: "photon" }).map((t) => t.id)).toEqual([a]);
  expect(searchTasks("boundary").length).toBe(2);
});

test("runSearch human output includes the task title (A6)", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "Boundary matcher", description: "matches PROD-12" });
  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runSearch("boundary", false);
  } finally {
    console.log = origLog;
  }
  expect(logs.some((l) => l.includes(a) && l.includes("Boundary matcher"))).toBe(true);
});

test("stats --project scopes totals, by-status, by-project, and regressions to one project", () => {
  const a = runNew("bug", { "no-dup-check": true, project: "photon", title: "a", description: "d" });
  runNew("bug", { "no-dup-check": true, project: "titan", title: "b", description: "d" });
  runRegressionAdd(a, { manual: "manual regression check" });

  const scoped = computeStats({ project: "photon" });
  expect(scoped.total).toBe(1);
  expect(scoped.byProject).toEqual([["photon", 1]]);
  expect(scoped.regressions).toBe(1);

  const all = computeStats();
  expect(all.total).toBe(2);
  expect(all.regressions).toBe(1);
});

// --- AIQA-0132: closed tasks hidden by default + open-first ranking -----------------------------

function markDoneViaPipeline(id: string): void {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("- [ ]", "- [x]"), "comment", {});
  runMove(id, "ready_for_manual_test");
  runPass(id, "passed");
  runDone(id);
}

const SEARCH_PROBE = "unique-frontend-widget-marker";

function seedOpenAndClosed(): { open: string; done: string } {
  const open = runNew("bug", { "no-dup-check": true, project: "photon", title: `Boundary ${SEARCH_PROBE}`, description: "Search default-hide repro." });
  const done = runNew("bug", { "no-dup-check": true, project: "photon", title: `Done ${SEARCH_PROBE}`, description: "Search default-hide repro." });
  markDoneViaPipeline(done);
  return { open, done };
}

test("searchTasks excludes done/archived by default and includeClosed restores them (AIQA-0132)", () => {
  const { open, done } = seedOpenAndClosed();

  expect(searchTasks(SEARCH_PROBE).map((t) => t.id)).toEqual([open]);

  const everything = searchTasks(SEARCH_PROBE, { includeClosed: true }).map((t) => t.id);
  expect(everything).toContain(open);
  expect(everything).toContain(done);
});

test("runSearch ranks open matches before closed ones when closed tasks are included (AIQA-0132)", () => {
  const { open, done } = seedOpenAndClosed();

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runSearch(SEARCH_PROBE, false, { includeClosed: true });
  } finally {
    console.log = origLog;
  }
  const lines = logs.filter((l) => l.includes(SEARCH_PROBE));
  expect(lines.length).toBe(2);
  expect(lines[0]).toContain(open);
  expect(lines[1]).toContain(done);
});

test("runSearch prints no closed tasks when closed tasks are not included (AIQA-0132)", () => {
  const { done } = seedOpenAndClosed();

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runSearch(SEARCH_PROBE, false);
  } finally {
    console.log = origLog;
  }
  expect(logs.join("\n")).not.toContain(done);
});

test("runSearch --json ranks open matches before closed ones too (Muse P1, AIQA-0132)", () => {
  const { open, done } = seedOpenAndClosed();

  const logs: string[] = [];
  const origLog = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runSearch(SEARCH_PROBE, true, { includeClosed: true });
  } finally {
    console.log = origLog;
  }
  // The JSON path is the agent-consumed format: even with closed tasks opted in, an open match
  // must come first, mirroring the human-path ranking.
  const ids = (JSON.parse(logs[0]) as Array<{ id: string }>).map((t) => t.id);
  expect(ids).toEqual([open, done]);
});
