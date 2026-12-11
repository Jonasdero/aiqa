import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { serializeFrontmatter } from "../../src/core/frontmatter";
import { createTask, migrateFromMarkdown } from "../../src/core/store";
import { runDbCommand } from "../../src/commands/db";
import { DEFAULT_PRIORITY, nowIso, type TaskData } from "../../src/core/task";

let tmpHome = "";

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-migrate-force-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function dbTask(title: string): string {
  const at = nowIso();
  const fields: Omit<TaskData, "id"> = {
    type: "bug", project: "p", status: "backlog", risk: "low", priority: DEFAULT_PRIORITY, repo: "", branch: "", commit: "",
    pr: "", linear_id: "", github_issue: "", regression_required: "false", created_at: at, updated_at: at,
  };
  return createTask(fields, `# ${title}\n`, { type: "bug" });
}

function markdownFile(name: string, data: Record<string, string>): void {
  fs.writeFileSync(path.join(tmpHome, "tasks", name), serializeFrontmatter(data, "# T\n"));
}

function validMarkdown(id: string): void {
  markdownFile(`${id}.md`, {
    id, type: "bug", project: "p", status: "backlog", risk: "low", priority: "100", repo: "", branch: "", commit: "", pr: "",
    linear_id: "", github_issue: "", regression_required: "false",
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
  });
}

function counts(): { tasks: number; events: number } {
  const db = getDb();
  const n = (t: string) => (db.query(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
  return { tasks: n("tasks"), events: n("events") };
}

function capture<T>(fn: () => T): { result?: T; error?: Error; out: string; err: string } {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const warn = spyOn(console, "error").mockImplementation(() => {});
  const warn2 = spyOn(console, "warn").mockImplementation(() => {});
  try {
    try { return { result: fn(), out: log.mock.calls.join("\n"), err: [...warn.mock.calls, ...warn2.mock.calls].join("\n") }; }
    catch (error) { return { error: error as Error, out: log.mock.calls.join("\n"), err: [...warn.mock.calls, ...warn2.mock.calls].join("\n") }; }
  } finally { log.mockRestore(); warn.mockRestore(); warn2.mockRestore(); }
}

function backups(): string[] {
  const dir = path.join(tmpHome, "backups");
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.includes(".bak-migrate-")) : [];
}

test("db migrate --force without --yes prints a dry-run summary, fails, and changes nothing", () => {
  dbTask("one");
  dbTask("two");
  validMarkdown("QA-0099");
  const before = counts();
  const { error } = capture(() => runDbCommand("migrate", { force: true }));
  expect(error?.message).toContain(`${before.tasks} task(s)`);
  expect(error?.message).toContain(`${before.events} event(s)`);
  const files = fs.readdirSync(path.join(tmpHome, "tasks")).filter((f) => f.endsWith(".md")).length;
  expect(error?.message).toContain(`Found ${files} task file(s)`);
  expect(error?.message).toContain("--yes");
  expect(counts()).toEqual(before);
  expect(backups()).toEqual([]);
});

test("db migrate --force --yes writes a consistent backup first and prints its path", () => {
  const id = dbTask("keep me");
  validMarkdown("QA-0099");
  const { error, out } = capture(() => runDbCommand("migrate", { force: true, yes: true }));
  expect(error).toBeUndefined();
  const [backup] = backups();
  expect(backup).toBeDefined();
  const backupFile = path.join(tmpHome, "backups", backup!);
  expect(out).toContain(backupFile);
  const copy = new Database(backupFile, { readonly: true });
  try {
    expect((copy.query("SELECT COUNT(*) AS c FROM tasks WHERE id=?").get(id) as { c: number }).c).toBe(1);
    expect((copy.query("SELECT COUNT(*) AS c FROM events").get() as { c: number }).c).toBeGreaterThan(0);
  } finally { copy.close(); }
});

test("forced migrate aborts before deleting anything when a task file has a missing or invalid id", () => {
  dbTask("keep me");
  validMarkdown("QA-0099");
  markdownFile("no-id.md", { type: "bug" });
  markdownFile("bad-id.md", { id: "not an id", type: "bug" });
  const before = counts();
  const { error } = capture(() => migrateFromMarkdown({ force: true }));
  expect(error?.message).toContain("no-id.md");
  expect(error?.message).toContain("bad-id.md");
  expect(counts()).toEqual(before);
  expect(backups()).toEqual([]);
});

test("non-forced migrate imports valid files and warns on stderr about each skipped file", () => {
  validMarkdown("QA-0099");
  markdownFile("no-id.md", { type: "bug" });
  const { error, err } = capture(() => runDbCommand("migrate", {}));
  expect(error).toBeUndefined();
  expect(err).toContain("no-id.md");
  expect(counts().tasks).toBe(1);
});

test("the migrate backup is not picked up by `git add -A` in the audit repo", () => {
  dbTask("keep me");
  validMarkdown("QA-0099");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-C", tmpHome, ...args]).stdout.toString();
  git("init");
  const { error } = capture(() => runDbCommand("migrate", { force: true, yes: true }));
  expect(error).toBeUndefined();
  expect(backups()).toHaveLength(1);
  git("add", "-A");
  expect(git("ls-files")).not.toContain(".bak-migrate-");
});

test("forced migrate keeps a preserved zone that is not in ZONES", () => {
  validMarkdown("QA-0099");
  capture(() => runDbCommand("migrate", {}));
  getDb().query("UPDATE tasks SET zone='legacy-a' WHERE id='QA-0099'").run();
  const { error } = capture(() => runDbCommand("migrate", { force: true, yes: true }));
  expect(error).toBeUndefined();
  expect((getDb().query("SELECT zone FROM tasks WHERE id='QA-0099'").get() as { zone: string }).zone).toBe("legacy-a");
});
