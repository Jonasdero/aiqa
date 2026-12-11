import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runProjectSet } from "../../src/commands/project";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { loadProjectProfile, upsertProjectProfile } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-github-cmd-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("project set --github rejects traversal, extra segments, multi-line and flag-like values", () => {
  for (const bad of ["a/../b", "a/b/c", "a/b\nc", "-x/y", "a/..", "../b", "./b", "noslash", "a/ b"]) {
    expect(() => runProjectSet("p", { github: bad })).toThrow();
  }
  expect(loadProjectProfile("p")).toBeNull();
});

test("project set --github enables sync and stamps github_since", () => {
  const before = Date.now();
  const p = runProjectSet("p", { github: "Owner/repo.x" });
  expect(p.githubRepo).toBe("Owner/repo.x");
  expect(Date.parse(p.githubSince!)).toBeGreaterThanOrEqual(before - 1000);
  expect(p.githubCursor).toBeNull();
});

test("re-enable after off, and repo change, reset since and clear cursor; off keeps other fields", async () => {
  runProjectSet("p", { github: "o/r", repo: "/repos/p" });
  const db = getDb();
  db.query("UPDATE project_profiles SET github_since='2000-01-01T00:00:00.000Z', github_cursor='2000-01-02T00:00:00.000Z' WHERE project='p'").run();

  // same repo, different case: not a change, since/cursor stay.
  let p = runProjectSet("p", { github: "O/R" });
  expect(p.githubSince).toBe("2000-01-01T00:00:00.000Z");
  expect(p.githubCursor).toBe("2000-01-02T00:00:00.000Z");

  // off: repo cleared, other fields + since/cursor kept.
  p = runProjectSet("p", { github: "off" });
  expect(p.githubRepo).toBeNull();
  expect(p.repo).toBe("/repos/p");
  expect(p.githubSince).toBe("2000-01-01T00:00:00.000Z");

  // re-enable resets since and clears cursor.
  await Bun.sleep(5);
  p = runProjectSet("p", { github: "o/r" });
  expect(p.githubSince).not.toBe("2000-01-01T00:00:00.000Z");
  expect(p.githubCursor).toBeNull();

  // switch to a different repo resets again.
  db.query("UPDATE project_profiles SET github_cursor='2000-01-02T00:00:00.000Z', github_since='2000-01-01T00:00:00.000Z' WHERE project='p'").run();
  p = runProjectSet("p", { github: "o/other" });
  expect(p.githubSince).not.toBe("2000-01-01T00:00:00.000Z");
  expect(p.githubCursor).toBeNull();
});

test("upsert with githubRepo undefined keeps the repo (null means off, undefined means keep)", () => {
  runProjectSet("p", { github: "o/r" });
  const p = upsertProjectProfile("p", { branch: "main" });
  expect(p.githubRepo).toBe("o/r");
  expect(p.githubSince).not.toBeNull();
});

test("project set requires at least one flag and lists --github in the hint", () => {
  expect(() => runProjectSet("p", {})).toThrow(/--github/);
});
