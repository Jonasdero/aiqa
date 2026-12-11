import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { writeEventsJsonl, autoCommit, runGit } from "../../src/core/git";
import { runGitInit } from "../../src/commands/git";
import { getDb } from "../../src/core/db";
import { eventsJsonlPath } from "../../src/core/paths";
import { createTask } from "../../src/core/store";
import { taskFilePath, nowIso } from "../../src/core/task";

let tmpHome: string;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-ej-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("writeEventsJsonl substitutes a placeholder for a corrupt detail row and continues past it", () => {
  const db = getDb();
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-01-01T00:00:00.000Z", $command: "test-cmd-1", $task_id: null, $detail: JSON.stringify({ foo: "bar" }),
  });
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-01-01T00:00:01.000Z", $command: "test-cmd-corrupt", $task_id: null, $detail: "not valid json{{{",
  });
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-01-01T00:00:02.000Z", $command: "test-cmd-2", $task_id: "QA-0001", $detail: JSON.stringify({ baz: 42 }),
  });
  db.close();

  expect(() => writeEventsJsonl()).not.toThrow();

  const content = fs.readFileSync(eventsJsonlPath(), "utf8");
  const lines = content.split("\n").filter((l) => l.length > 0);
  expect(lines.length).toBe(3);

  const row1 = JSON.parse(lines[0]);
  const row2 = JSON.parse(lines[1]);
  const row3 = JSON.parse(lines[2]);

  expect(row1.detail).toEqual({ foo: "bar" });
  expect(row2.detail).toEqual({ parseError: true, raw: "not valid json{{{" });
  expect(row3.detail).toEqual({ baz: 42 });

  // Sanity: processing continued past the corrupt row rather than stopping.
  expect(row2.command).toBe("test-cmd-corrupt");
  expect(row2.at).toBe("2026-01-01T00:00:01.000Z");
});

// --- Task 1 integration: autoCommit heals a stale projection before committing ------------------

function base() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}

test("autoCommit heals a stale task projection (missing file mtime) before committing", () => {
  const id = createTask(base(), "# T\n", { type: "bug" });
  runGitInit(); // enables git.enabled/auto_commit and makes the first commit

  const file = taskFilePath(id);
  // Simulate a crash-left-stale projection: on-disk content is garbage, older than the row.
  fs.writeFileSync(file, "stale garbage that a crash left behind");
  const old = new Date(Date.now() - 10_000);
  fs.utimesSync(file, old, old);

  autoCommit("test: heal stale projection");

  // The committed file content (HEAD's tasks/<id>.md) must be the healed, DB-derived projection,
  // not the stale garbage that was on disk before autoCommit ran.
  const committed = runGit(["show", `HEAD:tasks/${id}.md`]);
  expect(committed).not.toContain("stale garbage");
  expect(committed).toContain(`id: ${id}`);
});

// --- Task 2: append-only events.jsonl -----------------------------------------------------------

function insertTestEvent(at: string, command: string, detail: unknown): void {
  const db = getDb();
  db.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: at, $command: command, $task_id: null, $detail: JSON.stringify(detail),
  });
  db.close();
}

test("calling writeEventsJsonl twice with no new events between calls does not touch the file the second time", () => {
  insertTestEvent("2026-01-01T00:00:00.000Z", "cmd-1", { a: 1 });
  writeEventsJsonl();
  const before = fs.statSync(eventsJsonlPath()).mtimeMs;
  const contentBefore = fs.readFileSync(eventsJsonlPath(), "utf8");

  writeEventsJsonl();

  const after = fs.statSync(eventsJsonlPath()).mtimeMs;
  const contentAfter = fs.readFileSync(eventsJsonlPath(), "utf8");
  expect(after).toBe(before);
  expect(contentAfter).toBe(contentBefore);
});

test("inserting one more event after an initial writeEventsJsonl call appends it, leaving the earlier bytes unchanged", () => {
  insertTestEvent("2026-01-01T00:00:00.000Z", "cmd-1", { a: 1 });
  insertTestEvent("2026-01-01T00:00:01.000Z", "cmd-2", { a: 2 });
  writeEventsJsonl();
  const contentBefore = fs.readFileSync(eventsJsonlPath(), "utf8");

  insertTestEvent("2026-01-01T00:00:02.000Z", "cmd-3", { a: 3 });
  writeEventsJsonl();

  const contentAfter = fs.readFileSync(eventsJsonlPath(), "utf8");
  // Byte-prefix identity proves append-not-rewrite: the second call's output starts with exactly
  // the first call's bytes.
  expect(contentAfter.startsWith(contentBefore)).toBe(true);
  const lines = contentAfter.split("\n").filter((l) => l.length > 0);
  expect(lines.length).toBe(3);
  expect(JSON.parse(lines[0]).command).toBe("cmd-1");
  expect(JSON.parse(lines[1]).command).toBe("cmd-2");
  expect(JSON.parse(lines[2]).command).toBe("cmd-3");
});

test("deleting events.jsonl out from under the watermark triggers a full rebuild on the next call", () => {
  insertTestEvent("2026-01-01T00:00:00.000Z", "cmd-1", { a: 1 });
  insertTestEvent("2026-01-01T00:00:01.000Z", "cmd-2", { a: 2 });
  writeEventsJsonl();

  fs.rmSync(eventsJsonlPath(), { force: true });
  writeEventsJsonl();

  const lines = fs.readFileSync(eventsJsonlPath(), "utf8").split("\n").filter((l) => l.length > 0);
  expect(lines.length).toBe(2);
  expect(JSON.parse(lines[0]).command).toBe("cmd-1");
  expect(JSON.parse(lines[1]).command).toBe("cmd-2");
});

test("truncating events.jsonl out from under the watermark triggers a full rebuild on the next call", () => {
  insertTestEvent("2026-01-01T00:00:00.000Z", "cmd-1", { a: 1 });
  insertTestEvent("2026-01-01T00:00:01.000Z", "cmd-2", { a: 2 });
  writeEventsJsonl();

  fs.truncateSync(eventsJsonlPath(), 3); // corrupt: no longer matches the recorded watermark size
  writeEventsJsonl();

  const lines = fs.readFileSync(eventsJsonlPath(), "utf8").split("\n").filter((l) => l.length > 0);
  expect(lines.length).toBe(2);
  expect(JSON.parse(lines[0]).command).toBe("cmd-1");
  expect(JSON.parse(lines[1]).command).toBe("cmd-2");
});

test("the malformed-detail repair works on both a full rebuild and a subsequent incremental append", () => {
  insertTestEvent("2026-01-01T00:00:00.000Z", "cmd-good-1", { a: 1 });
  const db1 = getDb();
  db1.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-01-01T00:00:01.000Z", $command: "cmd-corrupt-1", $task_id: null, $detail: "not valid json{{{",
  });
  db1.close();
  writeEventsJsonl(); // full rebuild (no watermark yet)

  insertTestEvent("2026-01-01T00:00:02.000Z", "cmd-good-2", { b: 2 });
  const db2 = getDb();
  db2.query("INSERT INTO events (at,command,task_id,detail) VALUES ($at,$command,$task_id,$detail)").run({
    $at: "2026-01-01T00:00:03.000Z", $command: "cmd-corrupt-2", $task_id: null, $detail: "also not json}}}",
  });
  db2.close();
  writeEventsJsonl(); // incremental append

  const lines = fs.readFileSync(eventsJsonlPath(), "utf8").split("\n").filter((l) => l.length > 0);
  expect(lines.length).toBe(4);
  expect(JSON.parse(lines[1]).detail).toEqual({ parseError: true, raw: "not valid json{{{" });
  expect(JSON.parse(lines[3]).detail).toEqual({ parseError: true, raw: "also not json}}}" });
});
