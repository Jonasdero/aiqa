import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { showTask, showTaskJson } from "../../src/commands/show";
import { getDb } from "../../src/core/db";
import { listAttempts } from "../../src/core/store";

let tmpHome: string;
let tmpRepo: string;

function gitAt(repo: string, args: string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
}

function initRepoWithCommit(): string {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-attempts-repo-"));
  gitAt(repo, ["init"]);
  gitAt(repo, ["config", "user.email", "test@example.com"]);
  gitAt(repo, ["config", "user.name", "test"]);
  fs.writeFileSync(path.join(repo, "file.txt"), "hello\n");
  gitAt(repo, ["add", "-A"]);
  gitAt(repo, ["commit", "-m", "initial commit"]);
  return repo;
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-attempts-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  tmpRepo = initRepoWithCommit();
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_ACTOR;
  fs.rmSync(tmpHome, { recursive: true, force: true });
  fs.rmSync(tmpRepo, { recursive: true, force: true });
});

test("moving a task to in_progress opens an attempt recording the actor and start commit", () => {
  process.env.AIQA_ACTOR = "agent-alpha";
  const id = runNew("bug", { project: "p", title: "T", description: "Attempt ledger start.", repo: tmpRepo });
  runMove(id, "in_progress");

  const attempts = listAttempts(id);
  expect(attempts.length).toBe(1);
  expect(attempts[0].id).toBe("AT-0001");
  expect(attempts[0].taskId).toBe(id);
  expect(attempts[0].actor).toBe("agent-alpha");
  expect(attempts[0].startCommit).toBe(gitAt(tmpRepo, ["rev-parse", "HEAD"]).trim());
  expect(attempts[0].outcome).toBeNull();
  expect(attempts[0].endedAt).toBeNull();
});

test("no repo configured records an empty start commit instead of throwing", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "No repo configured." });
  runMove(id, "in_progress");
  const attempts = listAttempts(id);
  expect(attempts.length).toBe(1);
  expect(attempts[0].startCommit).toBe("");
});

test("leaving in_progress toward ready_for_manual_test closes the attempt as succeeded", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "Attempt succeeds.", repo: tmpRepo });
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");

  const attempts = listAttempts(id);
  expect(attempts.length).toBe(1);
  expect(attempts[0].outcome).toBe("succeeded");
  expect(attempts[0].endedAt).not.toBeNull();
  expect(attempts[0].endCommit).toBe(gitAt(tmpRepo, ["rev-parse", "HEAD"]).trim());
  expect(attempts[0].summary).toContain("move: in_progress -> ready_for_manual_test");
});

test("leaving in_progress back to backlog closes the attempt as abandoned", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "Attempt abandoned.", repo: tmpRepo });
  runMove(id, "in_progress");
  runMove(id, "backlog");

  const attempts = listAttempts(id);
  expect(attempts.length).toBe(1);
  expect(attempts[0].outcome).toBe("abandoned");
  expect(attempts[0].summary).toContain("move: in_progress -> backlog");
});

test("re-entering in_progress after an abandoned attempt starts a brand-new distinct attempt", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "Retry ledger." });
  runMove(id, "in_progress");
  runMove(id, "backlog"); // first attempt abandoned
  runMove(id, "in_progress"); // second attempt begins

  const attempts = listAttempts(id);
  expect(attempts.length).toBe(2);
  expect(attempts[0].id).toBe("AT-0001");
  expect(attempts[0].outcome).toBe("abandoned");
  expect(attempts[0].endedAt).not.toBeNull();
  expect(attempts[1].id).toBe("AT-0002");
  expect(attempts[1].outcome).toBeNull();
  expect(attempts[1].endedAt).toBeNull();
});

test("a stale open attempt left behind by a bypassed transition is superseded when a new attempt starts", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "Superseded safety net." });
  runMove(id, "in_progress"); // opens AT-0001

  // Simulate an invariant violation (e.g. a crash, or a direct DB edit) that moves the task's status
  // back out of in_progress WITHOUT going through updateTask's attempt-closing logic, leaving the
  // attempt row open even though the task is no longer in_progress.
  const db = getDb();
  db.query("UPDATE tasks SET status='backlog' WHERE id=?").run(id);
  db.close();

  runMove(id, "in_progress"); // opens AT-0002, must first close AT-0001 as superseded

  const attempts = listAttempts(id);
  expect(attempts.length).toBe(2);
  expect(attempts[0].id).toBe("AT-0001");
  expect(attempts[0].outcome).toBe("superseded");
  expect(attempts[0].endedAt).not.toBeNull();
  expect(attempts[1].id).toBe("AT-0002");
  expect(attempts[1].outcome).toBeNull();
});

test("aiqa show renders the Attempts section with outcome, actor, and summary", () => {
  process.env.AIQA_ACTOR = "agent-beta";
  const id = runNew("bug", { project: "p", title: "T", description: "Show renders attempts." });
  runMove(id, "in_progress");
  runMove(id, "ready_for_manual_test");
  runMove(id, "in_progress");

  const text = showTask(id);
  expect(text).toContain("## Attempts");
  expect(text).toContain("AT-0001");
  expect(text).toContain("succeeded");
  expect(text).toContain("agent-beta");
  expect(text).toContain("AT-0002");

  const json = showTaskJson(id);
  expect(json.attempts).toBeDefined();
  expect(json.attempts?.length).toBe(2);
  expect(json.attempts?.[0].outcome).toBe("succeeded");
  expect(json.attempts?.[1].outcome).toBeNull();
});

test("aiqa show omits the Attempts section when a task has never entered in_progress", () => {
  const id = runNew("bug", { project: "p", title: "T", description: "No attempts yet." });
  const text = showTask(id);
  expect(text).not.toContain("## Attempts");
  const json = showTaskJson(id);
  expect(json.attempts).toBeUndefined();
});
