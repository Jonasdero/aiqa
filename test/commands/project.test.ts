import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runProjectSet, runProjectShow, formatProjectShow } from "../../src/commands/project";
import { runNew } from "../../src/commands/new";
import { loadTask } from "../../src/core/store";
import { showTaskJson } from "../../src/commands/show";
import { runMove } from "../../src/commands/move";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-project-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("set creates a profile and show returns it", () => {
  const profile = runProjectSet("web", {
    repo: "/repos/web",
    branch: "main",
    "test-cmd": "bun test",
    "typecheck-cmd": "bunx tsc --noEmit",
    "build-cmd": "bun run build",
    "default-risk": "high",
  });
  expect(profile.project).toBe("web");
  expect(profile.repo).toBe("/repos/web");
  expect(profile.branch).toBe("main");
  expect(profile.testCmd).toBe("bun test");
  expect(profile.typecheckCmd).toBe("bunx tsc --noEmit");
  expect(profile.buildCmd).toBe("bun run build");
  expect(profile.defaultRisk).toBe("high");

  const shown = runProjectShow("web");
  expect(shown).toEqual(profile);
  expect(formatProjectShow(shown)).toContain("Repo: /repos/web");
  expect(formatProjectShow(shown)).toContain("Default risk: high");
});

test("set is an upsert: a later narrow call preserves fields set earlier", () => {
  runProjectSet("web", { repo: "/repos/web", "default-risk": "medium" });
  const updated = runProjectSet("web", { "test-cmd": "bun test" });
  expect(updated.repo).toBe("/repos/web");
  expect(updated.defaultRisk).toBe("medium");
  expect(updated.testCmd).toBe("bun test");
});

test("set requires at least one field", () => {
  expect(() => runProjectSet("web", {})).toThrow(/requires at least one of/);
});

test("set rejects an invalid --default-risk", () => {
  expect(() => runProjectSet("web", { "default-risk": "extreme" })).toThrow("--default-risk must be one of");
});

test("show throws for a project with no recorded profile", () => {
  expect(() => runProjectShow("unknown-project")).toThrow("No project profile found for: unknown-project");
});

test("aiqa new defaults --risk from the project profile when --risk is omitted", () => {
  runProjectSet("web", { "default-risk": "regulated" });
  const id = runNew("bug", { project: "web", title: "Login broken", description: "Cannot log in" });
  const { data } = loadTask(id);
  expect(data.risk).toBe("regulated");
});

test("aiqa new still defaults to medium when the project has no profile", () => {
  const id = runNew("bug", { project: "unprofiled", title: "T", description: "D" });
  const { data } = loadTask(id);
  expect(data.risk).toBe("medium");
});

test("aiqa new prefers an explicit --risk over the project profile default", () => {
  runProjectSet("web", { "default-risk": "regulated" });
  const id = runNew("bug", { project: "web", title: "T", description: "D", risk: "low" });
  const { data } = loadTask(id);
  expect(data.risk).toBe("low");
});

// Per-project ticket-id prefixes (additive, migration 009): a project can record --prefix, and
// task-id allocation (src/core/store.ts's allocateTaskId) resolves it, defaulting to "QA" when a
// project has none.
test("--prefix set on a project makes new tasks allocate sequential ids under that prefix", () => {
  runProjectSet("titan", { prefix: "TAIL" });
  const id1 = runNew("bug", { project: "titan", title: "T1", description: "D1" });
  const id2 = runNew("bug", { project: "titan", title: "T2", description: "D2" });
  expect(id1).toBe("TAIL-0001");
  expect(id2).toBe("TAIL-0002");
});

test("two projects with different prefixes allocate independently, interleaved, with no collision", () => {
  runProjectSet("titan", { prefix: "TAIL" });
  runProjectSet("foobar", { prefix: "FOO" });
  const a1 = runNew("bug", { project: "titan", title: "A1", description: "D" });
  const b1 = runNew("bug", { project: "foobar", title: "B1", description: "D" });
  const a2 = runNew("bug", { project: "titan", title: "A2", description: "D" });
  expect(a1).toBe("TAIL-0001");
  expect(b1).toBe("FOO-0001");
  expect(a2).toBe("TAIL-0002");
});

test("--prefix rejects lowercase, too short, too long, and reserved prefixes", () => {
  expect(() => runProjectSet("p", { prefix: "tail" })).toThrow("--prefix must be 2-8 uppercase letters");
  expect(() => runProjectSet("p", { prefix: "T" })).toThrow("--prefix must be 2-8 uppercase letters");
  expect(() => runProjectSet("p", { prefix: "TOOLONGPREFIX" })).toThrow("--prefix must be 2-8 uppercase letters");
  for (const reserved of ["QA", "PC", "OUT", "REV", "PRIN", "PTOK", "LINK", "LEASE", "AT", "REG", "VR"]) {
    expect(() => runProjectSet("p", { prefix: reserved })).toThrow(`--prefix "${reserved}" is reserved`);
  }
});

test("--prefix rejects a value already used by a different project, but allows re-setting one's own", () => {
  runProjectSet("titan", { prefix: "TAIL" });
  expect(() => runProjectSet("other", { prefix: "TAIL" })).toThrow('already used by project "titan"');
  // Idempotent: re-setting the same project's own prefix to the same value is not a conflict.
  expect(() => runProjectSet("titan", { prefix: "TAIL" })).not.toThrow();
});

test("a project with no --prefix ever set still allocates QA-#### ids", () => {
  const id = runNew("bug", { project: "unprefixed-project", title: "T", description: "D" });
  expect(id).toMatch(/^QA-\d{4,}$/);
});

test("a non-QA-prefixed task id round-trips through show and move with no QA-specific parsing", () => {
  runProjectSet("titan", { prefix: "TAIL" });
  const id = runNew("bug", { project: "titan", title: "T", description: "D" });
  expect(id).toBe("TAIL-0001");

  const shown = showTaskJson(id);
  expect(shown.data.id).toBe(id);
  expect(shown.data.status).toBe("backlog");

  runMove(id, "ready_for_ai");
  const { data } = loadTask(id);
  expect(data.status).toBe("ready_for_ai");
});
