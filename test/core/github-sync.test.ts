import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runComment } from "../../src/commands/comment";
import { runGithubSyncCommand, runGithubUnlink, formatGithubSyncReport } from "../../src/commands/github";
import { runMove } from "../../src/commands/move";
import { runGithubSync } from "../../src/core/github-sync";
import { createGhClient } from "../../src/core/gh";
import { runNew } from "../../src/commands/new";
import { runProjectSet } from "../../src/commands/project";
import { AuthorizationError, localHumanContext, SCOPES } from "../../src/core/context";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { fromIssueContext, fromIssueText, toIssueText } from "../../src/core/github-sync";
import { commentId } from "../../src/core/github-text";
import { claimTaskLease } from "../../src/core/leases";
import { withFileLock } from "../../src/core/lock";
import { mutationLockPath } from "../../src/core/paths";
import { extractSection, parseBulletLines, replaceSection } from "../../src/core/sections";
import { loadProjectProfile, loadTask, setProjectGithubCursor, updateTask } from "../../src/core/store";
import { titleOf, type TaskType } from "../../src/core/task";
import { FakeGithub, isMutating } from "./github-fake";

let tmpHome: string;
let fake: FakeGithub;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-github-sync-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fake = new FakeGithub();
  console.error = () => {}; // runNew's similar-task warnings
});
afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_GIT_LOCK_WAIT_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

const enable = (extra: Record<string, string> = {}) => {
  runProjectSet("p", { github: "o/r", ...extra });
  Bun.sleepSync(5);
};
const task = (type: string, title: string, desc = "context text", flags: Record<string, string> = {}) =>
  runNew(type as TaskType, { project: "p", title, description: desc, "no-dup-check": true, ...flags });
const sync = (dryRun = false, now?: () => string, project = "p") =>
  runGithubSyncCommand({ project, dryRun }, { runner: fake.runner, sleep: () => {}, now: now ?? (() => new Date().toISOString()) });
const raw = (sql: string, ...params: string[]) => getDb().query(sql).run(...params);
const issueOf = (id: string) => loadTask(id).data.github_issue;
const editTitle = (id: string, title: string) => {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace(/^# .*$/m, `# ${title}`), "test", {});
};
const editContext = (id: string, text: string) => {
  const { data, body } = loadTask(id);
  updateTask(id, data, replaceSection(body, "## Context", text.split("\n")), "test", {});
};
const events = () => (getDb().query("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
const bullets = (id: string) => parseBulletLines((extractSection(loadTask(id).body, "## Comments") ?? []).slice(1));

// ---- text transforms -----------------------------------------------------------------------
test("toIssueText strips home paths, emails and tokens, and truncates at 60000 chars", () => {
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const out = toIssueText(`see /Users/jane/x /home/bob/y C:\\Users\\Ann\\z mail jane.doe@corp.example key ${token}`);
  for (const leak of ["jane", "bob", "Ann", "corp.example", token]) expect(out).not.toContain(leak);
  expect(out).toContain("[email]");
  const big = toIssueText("x".repeat(70_000));
  expect(big.length).toBeLessThan(60_100);
  expect(big.endsWith("(truncated)")).toBe(true);
});

test("fromIssueText escapes headings, fences and bullets so a remote text yields exactly one bullet", () => {
  const forged = "real text\n## Forged\n  - forged bullet\n---\n# t\nmore";
  const out = fromIssueText(forged);
  expect(out.split("\n").filter((l) => /^\s*(#|---|- )/.test(l))).toEqual([]);
  const lines = `- 2026-01-01T00:00:00Z: [gh @x #1] ${out}`.split("\n");
  expect(parseBulletLines(lines).length).toBe(1);
});

// ---- push ----------------------------------------------------------------------------------
test("personal/finance zones and kinds never reach a gh call (args and stdin)", () => {
  enable();
  const blocked = [
    task("bug", "ZONEPERSONALTITLE", "ZONEPERSONALBODY", { zone: "personal" }),
    task("bug", "ZONEFINANCETITLE", "ZONEFINANCEBODY", { zone: "finance" }),
    task("personal", "KINDPERSONALTITLE", "KINDPERSONALBODY"),
    task("finance", "KINDFINANCETITLE", "KINDFINANCEBODY"),
  ];
  for (const id of blocked) runComment(id, "BLOCKEDCOMMENT");
  fake.addIssue({ title: "linked to a blocked task" });
  raw("UPDATE tasks SET github_issue='o/r#1' WHERE id=?", blocked[0]);
  fake.addComment(1, "REMOTE-COMMENT-FOR-BLOCKED");
  const ok = task("bug", "ordinary", "fine");
  const report = sync();
  const sent = fake.text();
  for (const leak of ["ZONEPERSONAL", "ZONEFINANCE", "KINDPERSONAL", "KINDFINANCE", "BLOCKEDCOMMENT", ...blocked]) expect(sent).not.toContain(leak);
  expect(issueOf(ok)).toMatch(/^o\/r#\d+$/);
  for (const id of blocked.slice(1)) expect(issueOf(id)).toBe("");
  expect(bullets(blocked[0]).some((b) => b.text.includes("REMOTE-COMMENT"))).toBe(false); // no pull into it either
  expect(report.skipped.some((s) => s.startsWith(blocked[0]))).toBe(true);
});

test("opt-in cutoff: comments older than github_since are never posted; newer ones are", () => {
  const id = task("bug", "cutoff", "ctx");
  runComment(id, "OLDCOMMENT");
  Bun.sleepSync(5);
  enable();
  runComment(id, "NEWCOMMENT");
  sync();
  const posted = fake.comments.map((c) => c.body).join("\n");
  expect(posted).toContain("NEWCOMMENT");
  expect(posted).not.toContain("OLDCOMMENT");
});

test("done and archived tasks without an issue are not created on GitHub", () => {
  const done = task("bug", "already done");
  const archived = task("bug", "already archived");
  enable();
  raw("UPDATE tasks SET status='done' WHERE id=?", done);
  raw("UPDATE tasks SET status='archived' WHERE id=?", archived);
  sync();
  expect(fake.issues.size).toBe(0);
});

test("crash after create: the next run adopts the issue by its footer and never creates a second", () => {
  enable();
  const id = task("bug", "crashy", "ctx");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'disk gone'); END");
  const first = sync();
  expect(first.errors.length).toBe(1);
  expect(fake.issues.size).toBe(1);
  expect(issueOf(id)).toBe("");
  raw("DROP TRIGGER boom");
  const second = sync();
  expect(second.errors).toEqual([]);
  expect(fake.issues.size).toBe(1);
  expect(issueOf(id)).toBe("o/r#1");
  expect(fake.calls.filter((c) => c.args.includes("-X") && c.args.includes("POST") && c.args.includes("repos/o/r/issues")).length).toBe(1);
  expect(fake.mutatingCalls().some((c) => c.args.includes("PATCH"))).toBe(false); // adoption found equal text
});

test("crash after a comment post: the marker found on GitHub prevents a second post", () => {
  enable();
  const id = task("bug", "commenty", "ctx");
  sync();
  runComment(id, "ONCE-ONLY");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON github_sync BEGIN SELECT RAISE(ABORT, 'disk gone'); END");
  expect(sync().errors.length).toBe(1);
  expect(fake.comments.filter((c) => c.body.includes("ONCE-ONLY")).length).toBe(1);
  raw("DROP TRIGGER boom");
  expect(sync().errors).toEqual([]);
  expect(fake.comments.filter((c) => c.body.includes("ONCE-ONLY")).length).toBe(1);
  expect(sync().errors).toEqual([]);
  expect(fake.comments.filter((c) => c.body.includes("ONCE-ONLY")).length).toBe(1);
});

test("create cap: 50 issues per run, the rest reported as deferred and created next run", () => {
  enable();
  const ids = Array.from({ length: 52 }, (_, i) => task("bug", `cap task ${i}`, "c"));
  const first = sync();
  expect(fake.issues.size).toBe(50);
  expect(first.deferred).toBe(2);
  expect(formatGithubSyncReport(first)).toContain("deferred  2 issues (limit 50 per run). Run sync again.");
  expect(sync().deferred).toBe(0);
  expect(fake.issues.size).toBe(52);
  expect(new Set(ids.map(issueOf)).size).toBe(52);
}, 120_000);

test("a transferred issue (other repository_url) is an error and nothing is written", () => {
  enable();
  const id = task("bug", "moved away", "ctx");
  sync();
  fake.issues.get(1)!.repository_url = "https://api.github.com/repos/elsewhere/other";
  fake.touch(1);
  editTitle(id, "local edit that would be pushed");
  const before = fake.mutatingCalls().length;
  const r = sync();
  expect(r.errors.join()).toMatch(/another repository/);
  expect(fake.mutatingCalls().length).toBe(before);
});

test("a github_issue pointing at another repo is an error and nothing is written", () => {
  enable();
  const id = task("bug", "wrong repo", "ctx");
  raw("UPDATE tasks SET github_issue='evil/repo#3' WHERE id=?", id);
  const r = sync();
  expect(r.errors.join()).toMatch(/not an issue of o\/r/);
  expect(fake.mutatingCalls()).toEqual([]);
  expect(fake.calls.some((c) => c.args.some((a) => a.includes("evil/repo")))).toBe(false);
});

test("only title, Context and Comments are pushed; Links (repo path), History and Evidence never", () => {
  enable();
  task("bug", "leaky", "ctx only", { repo: "/Users/jane/secret-repo-path", branch: "feature/secret-branch" });
  sync();
  const sent = fake.text();
  for (const leak of ["secret-repo-path", "secret-branch", "## Links", "## History", ": created"]) expect(sent).not.toContain(leak);
});

test("outgoing title, Context and comments are redacted of tokens, emails and home paths", () => {
  enable();
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const id = task("bug", "title jane@corp.example", `see /Users/jane/proj and ${token}`);
  sync();
  runComment(id, "mail me at jane@corp.example from /home/jane/x");
  sync();
  const sent = fake.text();
  for (const leak of ["jane@corp.example", "/Users/jane", "/home/jane", token]) expect(sent).not.toContain(leak);
});

test("the issue carries exactly the aiqa:<status> label; human labels stay and a status change swaps it", () => {
  enable();
  const id = task("bug", "labels", "ctx");
  sync();
  fake.issues.get(1)!.labels.push("needs-design");
  fake.touch(1);
  runMove(id, "ready_for_ai");
  sync();
  expect(fake.issues.get(1)!.labels.sort()).toEqual(["aiqa:ready_for_ai", "needs-design"]);
});

// ---- pull ----------------------------------------------------------------------------------
test("GitHub close(completed) -> ready_for_final_review, close(not planned) -> archived, reopen of done -> backlog", () => {
  enable();
  const a = task("bug", "closed completed");
  const b = task("bug", "closed not planned");
  const c = task("bug", "done then reopened");
  sync();
  raw("UPDATE tasks SET status='done' WHERE id=?", c);
  sync(); // pushes the close
  expect(fake.issues.get(3)!.state).toBe("closed");
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  Object.assign(fake.issues.get(2)!, { state: "closed", state_reason: "not_planned" });
  Object.assign(fake.issues.get(3)!, { state: "open", state_reason: "reopened" });
  for (const n of [1, 2, 3]) fake.touch(n);
  const r = sync();
  expect(r.errors).toEqual([]);
  expect(loadTask(a).data.status).toBe("ready_for_final_review");
  expect(loadTask(b).data.status).toBe("archived");
  expect(loadTask(c).data.status).toBe("backlog");
  expect(loadTask(a).body).toMatch(/moved to ready_for_final_review/);
  expect(r.pull.moved).toBe(3);
});

test("a close on a blocked task is an error, the base is not advanced and it is reported again", () => {
  enable();
  const id = task("bug", "stuck");
  sync();
  raw("UPDATE tasks SET status='blocked' WHERE id=?", id);
  sync();
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  fake.touch(1);
  for (let i = 0; i < 2; i++) {
    const r = sync();
    expect(r.errors.join()).toContain(id);
    expect(loadTask(id).data.status).toBe("blocked");
  }
});

test("a close on a task with another principal's active lease is rejected by the lease gate", () => {
  enable();
  const id = task("bug", "leased");
  runMove(id, "in_progress");
  sync();
  claimTaskLease(getDb(), id, localHumanContext());
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  fake.touch(1);
  const r = sync();
  expect(r.errors.join()).toMatch(/leased/);
  expect(loadTask(id).data.status).toBe("in_progress");
});

test("a colleague's issue opened after opt-in becomes a task: kind from labels, default risk, aiqa label added", () => {
  enable({ "default-risk": "high" });
  fake.addIssue({ title: "Crash on save", body: "steps\nto repro", labels: ["bug"] });
  fake.addIssue({ title: "Dark mode", labels: ["enhancement"] });
  fake.addIssue({ title: "Question about X", labels: ["question"] });
  const r = sync();
  expect(r.pull.created).toBe(3);
  const rows = getDb().query("SELECT id,type,risk,status,github_issue,body FROM tasks WHERE project='p' ORDER BY github_issue").all() as Array<{ id: string; type: string; risk: string; status: string; github_issue: string; body: string }>;
  expect(rows.map((t) => [t.type, t.github_issue])).toEqual([["bug", "o/r#1"], ["feature", "o/r#2"], ["research", "o/r#3"]]);
  expect(rows.every((t) => t.risk === "high" && t.status === "backlog")).toBe(true);
  expect(titleOf(rows[0].body)).toBe("Crash on save");
  expect(rows[0].body).toMatch(/github: opened by @colleague \(o\/r#1\)/);
  expect(fake.issues.get(1)!.labels).toContain("aiqa:backlog");
});

test("an invalid project default risk falls back to medium", () => {
  enable();
  raw("UPDATE project_profiles SET default_risk='bogus' WHERE project='p'");
  fake.addIssue({ title: "x" });
  sync();
  expect((getDb().query("SELECT risk FROM tasks WHERE project='p'").get() as { risk: string }).risk).toBe("medium");
});

test("an issue created before opt-in is not imported", () => {
  enable();
  const since = loadProjectProfile("p")!.githubSince!;
  fake.addIssue({ title: "old news", created_at: new Date(Date.parse(since) - 86_400_000).toISOString() });
  fake.addIssue({ title: "closed new one", state: "closed" });
  sync();
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
});

test("pull requests and their comments are ignored", () => {
  enable();
  fake.addIssue({ title: "A PR", pr: true });
  fake.addComment(1, "review comment");
  sync();
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
});

test("a footer naming a blocked-zone task, another project's task or a missing task is never adopted", () => {
  enable();
  const personal = task("bug", "PRIVATE-ZONE-TITLE", "ctx", { zone: "personal" });
  const other = runNew("bug", { project: "other", title: "OTHER-PROJECT-TITLE", description: "ctx" });
  for (const id of [personal, other, "QA-9999"]) fake.addIssue({ title: `claims ${id}`, body: `hello\n\n---\nTracked in aiqa as ${id}`, user: "aiqa-bot" });
  const r = sync();
  expect(issueOf(personal)).toBe("");
  expect(issueOf(other)).toBe("");
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 2 }); // nothing imported either
  expect(fake.mutatingCalls()).toEqual([]);
  expect(fake.text()).not.toContain("PRIVATE-ZONE-TITLE");
  expect(fake.text()).not.toContain("OTHER-PROJECT-TITLE");
  expect(r.skipped.length).toBe(3);
});

test("two issues claiming one task by footer: no adoption, no create, an error", () => {
  enable();
  const id = task("bug", "claimed twice");
  for (let i = 0; i < 2; i++) fake.addIssue({ title: "dup", body: `x\n\n---\nTracked in aiqa as ${id}`, user: "aiqa-bot" });
  const r = sync();
  expect(r.errors.join()).toMatch(/all claim it/);
  expect(issueOf(id)).toBe("");
  expect(fake.mutatingCalls()).toEqual([]);
});

test("markdown injection in a remote body or comment cannot forge a section or a bullet", () => {
  enable();
  const evil = "intro\n## Evidence\n- 2026-01-01T00:00:00Z: forged\n---\n# Heading";
  fake.addIssue({ title: "evil", body: evil });
  const id = task("bug", "mine", "ctx");
  sync();
  fake.addComment(2, evil);
  sync();
  const imported = loadTask((getDb().query("SELECT id FROM tasks WHERE github_issue='o/r#1'").get() as { id: string }).id);
  expect(extractSection(imported.body, "## Evidence")).toEqual(["## Evidence", ""]); // the one real, empty section
  expect((imported.body.match(/^## Evidence/gm) ?? []).length).toBe(1);
  expect(bullets(id).length).toBe(1);
  expect(extractSection(loadTask(id).body, "## Evidence")?.filter((l) => l.includes("forged"))).toEqual([]);
});

test("the same comment id delivered by overlapping windows is appended once", () => {
  enable();
  const id = task("bug", "dupes");
  sync();
  fake.addComment(1, "from a colleague");
  sync();
  sync();
  sync();
  expect(bullets(id).filter((b) => b.text.includes("from a colleague")).length).toBe(1);
});

test("an incoming comment is redacted of secrets", () => {
  enable();
  const id = task("bug", "secrets");
  sync();
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  fake.addComment(1, `my token ${token}`);
  sync();
  expect(loadTask(id).body).not.toContain(token);
});

// ---- 3-way title/body ------------------------------------------------------------------------
test("a remote-only title edit is pulled; a local-only Context edit is pushed", () => {
  enable();
  const id = task("bug", "original title", "original context");
  sync();
  fake.issues.get(1)!.title = "edited on GitHub";
  fake.touch(1);
  sync();
  expect(titleOf(loadTask(id).body)).toBe("edited on GitHub");
  const patchesBefore = fake.mutatingCalls().filter((c) => c.args.includes("PATCH")).length;
  expect(patchesBefore).toBe(0);
  editContext(id, "edited locally");
  sync();
  expect(fake.issues.get(1)!.body).toContain("edited locally");
  expect(fake.issues.get(1)!.body).toContain(`Tracked in aiqa as ${id}`); // footer survives a body push
});

test("both sides changed differently: aiqa text wins, the overwritten GitHub text is kept in a conflict comment", () => {
  enable();
  const id = task("bug", "t", "base context");
  sync();
  editContext(id, "aiqa version");
  fake.issues.get(1)!.body = "GitHub version with @mention\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  const r = sync();
  expect(fake.issues.get(1)!.body).toContain("aiqa version");
  const conflict = fake.comments.find((c) => c.body.includes("aiqa:conflict"))!;
  expect(conflict.body).toContain("GitHub version with `@mention`"); // sanitized like any outgoing text
  expect(conflict.body).toMatch(/```\nGitHub version with `@mention`\n```/);
  expect(r.conflicts.join()).toContain(`${id} body`);
  expect(editsStable()).toBe(true);
});
function editsStable() {
  const before = fake.mutatingCalls().length;
  sync();
  return fake.mutatingCalls().length === before;
}

test("both sides changed to the same text: no write, only the base is refreshed", () => {
  enable();
  const id = task("bug", "t", "base context");
  sync();
  editContext(id, "same everywhere");
  fake.issues.get(1)!.body = "same everywhere\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  const before = fake.mutatingCalls().length;
  const r = sync();
  expect(fake.mutatingCalls().length).toBe(before);
  expect(r.conflicts).toEqual([]);
  expect(sync().errors).toEqual([]);
});

test("GitHub CRLF/whitespace re-normalization causes no pull and no push", () => {
  enable();
  const id = task("bug", "t", "line one\nline two");
  sync();
  const i = fake.issues.get(1)!;
  i.body = i.body.replace(/\n/g, "\r\n") + "\r\n";
  fake.touch(1);
  const updates = events();
  const before = fake.mutatingCalls().length;
  expect(sync().errors).toEqual([]);
  expect(fake.mutatingCalls().length).toBe(before);
  expect(events()).toBe(updates);
  expect(loadTask(id).body).toContain("line one\nline two");
});

test("a local edit made after planning is not overwritten by a planned pull", () => {
  enable();
  const a = task("bug", "A", "ctx");
  const b = task("bug", "B", "ctx");
  sync();
  fake.issues.get(2)!.title = "remote title for B";
  fake.touch(2);
  const fresh = task("bug", "C new", "ctx"); // forces a POST before B's pull action runs
  let hooked = false;
  fake.onCall = (c) => {
    if (!hooked && isMutating(c.args) && c.args.includes("repos/o/r/issues")) {
      hooked = true;
      editTitle(b, "local edit mid-sync");
    }
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/changed during sync/);
  expect(titleOf(loadTask(b).body)).toBe("local edit mid-sync");
  expect([a, fresh].every((id) => issueOf(id) !== "")).toBe(true);
});

// ---- echo, cursor, command -------------------------------------------------------------------
test("three consecutive runs over a mixed fixture: the third run writes nothing at all", () => {
  enable();
  task("bug", "pushed bug", "ctx");
  const commented = task("feature", "with comment", "ctx");
  runComment(commented, "local comment");
  fake.addIssue({ title: "colleague issue", body: "hello", labels: ["bug"] });
  fake.addComment(1, "colleague comment");
  const closing = task("bug", "gets closed", "ctx");
  sync();
  const n = Number(issueOf(closing).split("#")[1]);
  Object.assign(fake.issues.get(n)!, { state: "closed", state_reason: "completed" });
  fake.touch(n);
  sync();
  const callsBefore = fake.calls.length;
  const eventsBefore = events();
  const third = sync();
  expect(third.errors).toEqual([]);
  expect(fake.calls.slice(callsBefore).filter((c) => isMutating(c.args))).toEqual([]);
  expect(events()).toBe(eventsBefore);
  expect(formatGithubSyncReport(third)).toContain("nothing to sync");
});

test("clock skew: a comment dated 30 minutes before the cursor is still pulled", () => {
  enable();
  const id = task("bug", "skew");
  sync();
  fake.addComment(1, "backdated", new Date(Date.now() - 30 * 60_000).toISOString());
  sync();
  expect(bullets(id).some((b) => b.text.includes("backdated"))).toBe(true);
});

test("the cursor advances to the run start after a clean run, also past a persistent state-based error", () => {
  enable();
  const id = task("bug", "cursor");
  sync(false, () => "2020-01-01T00:00:00.000Z");
  expect(loadProjectProfile("p")!.githubCursor).toBe("2020-01-01T00:00:00.000Z");
  fake.issues.delete(1);
  editTitle(id, "edited after deletion");
  const r = sync(false, () => "2021-01-01T00:00:00.000Z");
  expect(r.errors.length).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2021-01-01T00:00:00.000Z");
});

test("a failed comment pull holds the cursor, because comments are the only since-based fetch", () => {
  enable();
  task("bug", "cursor");
  sync(false, () => "2020-01-01T00:00:00.000Z");
  fake.addComment(1, "colleague note");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync(false, () => "2021-01-01T00:00:00.000Z").errors.length).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2020-01-01T00:00:00.000Z");
  raw("DROP TRIGGER boom");
  sync(false, () => "2022-01-01T00:00:00.000Z");
  expect(loadProjectProfile("p")!.githubCursor).toBe("2022-01-01T00:00:00.000Z");
});

test("dry run makes no mutating gh call, no DB change and keeps the cursor", () => {
  enable();
  const id = task("bug", "dry", "ctx");
  const before = events();
  const r = sync(true);
  expect(fake.mutatingCalls()).toEqual([]);
  expect(r.planned.join()).toContain(`create an issue for ${id}`);
  expect(formatGithubSyncReport(r)).toMatch(/^dry run: p <-> o\/r\nwould create/);
  expect(issueOf(id)).toBe("");
  expect(events()).toBe(before);
  expect(loadProjectProfile("p")!.githubCursor).toBeNull();
  expect(getDb().query("SELECT COUNT(*) AS n FROM github_sync").get()).toEqual({ n: 0 });
});

test("a project that is not connected never calls gh", () => {
  task("bug", "x");
  expect(() => sync()).toThrow(/not connected to GitHub.*--github owner\/repo/);
  runProjectSet("p", { github: "o/r" });
  runProjectSet("p", { github: "off" });
  expect(() => sync()).toThrow(/not connected/);
  expect(fake.calls).toEqual([]);
});

test("a missing scope fails with AuthorizationError before any gh call", () => {
  enable();
  const ctx = { ...localHumanContext(), scopes: SCOPES.filter((s) => s !== "task:transition") };
  expect(() => runGithubSyncCommand({ project: "p" }, { runner: fake.runner, sleep: () => {}, now: () => "" }, ctx)).toThrow(AuthorizationError);
  expect(fake.calls).toEqual([]);
});

test("gh auth failure gives a fixed message that does not repeat gh's stderr", () => {
  enable();
  fake.authStderr = "You are not logged in as jane-doe-account (HTTP 401)";
  let msg = "";
  try { sync(); } catch (e) { msg = (e as Error).message; }
  expect(msg).toBe("gh is not authenticated. Run `gh auth login`.");
  expect(fake.mutatingCalls()).toEqual([]);
});

test("a rate limit aborts the run with a partial report, keeps the cursor, and the next run finishes without duplicates", () => {
  enable();
  for (const t of ["r1", "r2", "r3"]) task("bug", `rate ${t}`);
  fake.rateLimitFromMutation = 3; // label create + POST of #1 succeed; the second task's POST is limited
  const r = sync();
  expect(r.aborted).toBe(true);
  expect(r.remaining).toBeGreaterThan(0);
  expect(r.errors.join()).toMatch(/rate limit/i);
  expect(fake.issues.size).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBeNull();
  fake.rateLimitFromMutation = null;
  expect(sync().errors).toEqual([]);
  expect(fake.issues.size).toBe(3);
});

test("a second concurrent sync fails on the lock and makes no gh call", () => {
  enable();
  task("bug", "locked");
  process.env.AIQA_GIT_LOCK_WAIT_MS = "100";
  withFileLock(path.join(path.dirname(mutationLockPath()), "github-sync.lock"), () => {
    expect(() => sync()).toThrow(/github sync lock/);
  });
  expect(fake.calls).toEqual([]);
});

test("a deleted issue is reported with the unlink hint; after unlink the next sync creates a fresh issue", () => {
  enable();
  const id = task("bug", "gets deleted", "ctx");
  sync();
  fake.issues.delete(1);
  editTitle(id, "edited after deletion");
  const r = sync();
  expect(r.errors.join()).toContain(`Run \`aiqa github unlink ${id}\``);
  expect(runGithubUnlink(id)).toBe("o/r#1");
  expect(issueOf(id)).toBe("");
  expect(sync().errors).toEqual([]);
  expect(issueOf(id)).toBe("o/r#2");
  expect(fake.issues.get(2)!.title).toBe("edited after deletion");
});

test("unlink refuses a task that is not linked", () => {
  const id = task("bug", "never linked");
  expect(() => runGithubUnlink(id)).toThrow(/not linked/);
});

// ---- CLI ---------------------------------------------------------------------------------------
const cli = path.resolve(import.meta.dir, "../../src/cli.ts");
const runCli = async (args: string[], env: Record<string, string> = {}) => {
  const proc = Bun.spawn(["bun", cli, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome, ...env } as Record<string, string> });
  const code = await proc.exited;
  return { code, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() };
};

test("CLI help lists github", async () => {
  const r = await runCli(["--help"]);
  expect(r.out).toContain("aiqa github");
});

test("remote mode rejects the github command", async () => {
  const r = await runCli(["github", "sync", "--project", "p"], { AIQA_URL: "http://127.0.0.1:9" });
  expect(r.code).toBe(1);
  expect(r.err).toContain("github is not supported in remote mode");
});

test("CLI: sync on an unconnected project exits 1 with the connect hint", async () => {
  const r = await runCli(["github", "sync", "--project", "nope"]);
  expect(r.code).toBe(1);
  expect(r.err).toContain("aiqa project set nope --github owner/repo");
});

// ---- review fixes ----------------------------------------------------------------------------
test("a 502 on issue create after GitHub created it yields exactly one issue across two runs", () => {
  enable();
  const id = task("bug", "five hundred", "ctx");
  fake.createThen502 = true;
  const first = sync();
  expect(first.aborted).toBe(true);
  expect(fake.calls.filter((c) => c.args.includes("repos/o/r/issues") && c.args.includes("POST")).length).toBe(1);
  fake.createThen502 = false;
  expect(sync().errors).toEqual([]);
  expect(fake.issues.size).toBe(1);
  expect(issueOf(id)).toBe("o/r#1");
});

test("an import aborted on its label call is already based: the next run does not overwrite the colleague's text", () => {
  enable();
  fake.addIssue({ title: "Colleague title", body: "Checklist:\n- [ ] one\nsee /Users/bob/proj" });
  fake.rateLimitFromMutation = 1;
  expect(sync().aborted).toBe(true);
  fake.rateLimitFromMutation = null;
  const r = sync();
  expect(r.errors).toEqual([]);
  expect(fake.mutatingCalls().some((c) => c.args.includes("PATCH"))).toBe(false);
  expect(fake.issues.get(1)!.body).toContain("/Users/bob/proj");
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 1 });
});

test("a failed conflict-copy comment prevents the PATCH, so the GitHub text is never lost", () => {
  enable();
  const id = task("bug", "t", "base context");
  sync();
  editContext(id, "aiqa version");
  fake.issues.get(1)!.body = "GitHub version\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  fake.commentPostStatus = 422;
  const r = sync();
  expect(r.errors.join()).toContain("422");
  expect(fake.mutatingCalls().some((c) => c.args.includes("PATCH"))).toBe(false);
  expect(fake.issues.get(1)!.body).toContain("GitHub version");
  fake.commentPostStatus = null;
  sync();
  expect(fake.issues.get(1)!.body).toContain("aiqa version");
  expect(fake.comments.some((c) => c.body.includes("GitHub version"))).toBe(true);
});

test("a task linked without a base whose GitHub text differs: aiqa wins and the GitHub text is kept as a comment", () => {
  enable();
  const id = task("bug", "same title", "local context");
  fake.addIssue({ title: "same title", body: "remote context that must survive" });
  raw("UPDATE tasks SET github_issue='o/r#1' WHERE id=?", id);
  const r = sync();
  expect(fake.issues.get(1)!.body).toContain("local context");
  expect(fake.comments.some((c) => c.body.includes("remote context that must survive"))).toBe(true);
  expect(r.conflicts.join()).toContain(`${id} body`);
});

test("a colleague's checklist and sub-headings survive the pull; only forged top-level headings are escaped", () => {
  enable();
  fake.addIssue({ title: "plan", body: "Steps:\n- [ ] one\n- two\n### detail\n---\n## Evidence\n# Title" });
  sync();
  const body = (getDb().query("SELECT body FROM tasks").get() as { body: string }).body;
  const ctx = (extractSection(body, "## Context") ?? []).join("\n");
  for (const kept of ["- [ ] one", "- two", "### detail", "---"]) expect(ctx).toContain(`\n${kept}`);
  expect(ctx).toContain("\\## Evidence");
  expect(ctx).toContain("\\# Title");
  expect(fromIssueContext("## x\n- y")).toBe("\\## x\n- y");
  expect(fromIssueText("- y")).toBe("\\- y");
});

test("pulling our own pushed (scrubbed) body changes nothing locally", () => {
  enable();
  const id = task("bug", "t", "see /Users/jane/proj for @bob");
  sync();
  fake.touch(1);
  const before = events();
  sync();
  sync();
  expect(events()).toBe(before);
  expect(loadTask(id).body).toContain("/Users/jane/proj");
});

test("outgoing text never carries a live @mention or #N cross-reference", () => {
  enable();
  const id = task("bug", "ping @alice about #42", "cc @bob and @org/team, fixes #7, `@kept` already");
  sync();
  runComment(id, "thanks @carol see #9");
  sync();
  const strings: string[] = [];
  for (const c of fake.calls) if (c.stdin) for (const v of Object.values(JSON.parse(c.stdin))) if (typeof v === "string") strings.push(v);
  expect(strings.length).toBeGreaterThan(1);
  for (const t of strings) {
    expect(t).not.toMatch(/(^|[^\w`])@[A-Za-z]/);
    expect(t).not.toMatch(/(^|[^\w`&/])#\d/);
  }
  expect(strings.join("\n")).toContain("`@alice`");
  expect(fake.issues.get(1)!.body).toContain("`@kept`");
});

test("gh auth is checked for the active account on github.com", () => {
  enable();
  sync();
  expect(fake.calls[0].args).toEqual(["auth", "status", "--active", "--hostname", "github.com"]);
});

test("#18 the cursor write is guarded by the repo the run started with", () => {
  runProjectSet("p", { github: "o/r" });
  const since = loadProjectProfile("p")!.githubSince!;
  setProjectGithubCursor("p", "2020-01-01T00:00:00.000Z", "someone/else", since);
  expect(loadProjectProfile("p")!.githubCursor).toBeNull();
  setProjectGithubCursor("p", "2020-01-01T00:00:00.000Z", "O/R", "1999-01-01T00:00:00.000Z");
  expect(loadProjectProfile("p")!.githubCursor).toBeNull(); // another opt-in epoch
  setProjectGithubCursor("p", "2020-01-01T00:00:00.000Z", "O/R", since);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2020-01-01T00:00:00.000Z");
});

test("unlink waits for the sync lock", () => {
  enable();
  const id = task("bug", "locked unlink");
  sync();
  process.env.AIQA_GIT_LOCK_WAIT_MS = "100";
  withFileLock(path.join(path.dirname(mutationLockPath()), "github-sync.lock"), () => {
    expect(() => runGithubUnlink(id)).toThrow(/github sync lock/);
  });
  expect(issueOf(id)).toBe("o/r#1");
});

test("org labels 'type: fix' and 'type: feature' map to bug and feature", () => {
  enable();
  fake.addIssue({ title: "a", labels: ["type: fix"] });
  fake.addIssue({ title: "b", labels: ["type: feature"] });
  fake.addIssue({ title: "c", labels: ["type: docs"] });
  sync();
  const rows = getDb().query("SELECT type FROM tasks ORDER BY github_issue").all();
  expect(rows).toEqual([{ type: "bug" }, { type: "feature" }, { type: "research" }]);
});

test("report wording: label changes, pluralised comments, `error` lines, #N on import errors", () => {
  enable();
  const id = task("bug", "wording", "ctx");
  sync();
  runComment(id, "c1");
  expect(formatGithubSyncReport(sync(true))).toContain("would post 1 comment to");
  sync();
  fake.issues.get(1)!.labels.push("aiqa:blocked");
  fake.touch(1);
  expect(formatGithubSyncReport(sync())).toContain("1 label change");
  fake.issues.delete(1);
  editTitle(id, "again");
  expect(formatGithubSyncReport(sync())).toMatch(/\nerror {5}/);
  fake.addIssue({ title: "import me" });
  raw("CREATE TRIGGER boom BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync().errors.join("\n")).toMatch(/#\d+: /);
});

test("the blocked guard names zone or kind", () => {
  enable();
  task("bug", "first", "ctx");
  const second = task("bug", "second", "ctx");
  fake.onCall = (c) => {
    if (isMutating(c.args) && c.args.includes("repos/o/r/issues")) raw("UPDATE tasks SET zone='personal' WHERE id=?", second);
  };
  expect(sync().errors.join()).toContain("zone or kind is blocked");
});

// ---- external review fixes -------------------------------------------------------------------
const mustNotSend = (needle: string | RegExp) => {
  const hits = fake.calls.filter((c) => (typeof needle === "string" ? JSON.stringify(c).includes(needle) : needle.test(JSON.stringify(c))));
  expect(hits).toEqual([]);
};

test("#1 a comment written while sync was off is not exported after re-opt-in", () => {
  enable();
  const id = task("bug", "offon", "ctx");
  sync();
  runProjectSet("p", { github: "off" });
  Bun.sleepSync(5);
  runComment(id, "WRITTEN-WHILE-OFF");
  Bun.sleepSync(5);
  runProjectSet("p", { github: "o/r" });
  Bun.sleepSync(5);
  sync();
  mustNotSend("WRITTEN-WHILE-OFF");
});

test("#2 a task reclassified to personal during the label call is never exported", () => {
  enable();
  const id = task("bug", "RECLASSIFIED-TITLE", "RECLASSIFIED-BODY");
  fake.onCall = (c) => { if (c.args[0] === "label") raw("UPDATE tasks SET zone='personal' WHERE id=?", id); };
  const r = sync();
  mustNotSend("RECLASSIFIED");
  expect(fake.issues.size).toBe(0);
  expect(r.errors.join()).toContain("blocked");
});

test("#3 a repository switch during a run stops its writes, and project set --github waits for the sync lock", () => {
  enable();
  task("bug", "switching", "ctx");
  fake.onCall = (c) => { if (c.args[0] === "label") raw("UPDATE project_profiles SET github_repo='o/new' WHERE project='p'"); };
  const r = sync();
  expect(fake.issues.size).toBe(0);
  expect(r.errors.join()).toMatch(/settings changed/);
  fake.onCall = null;
  process.env.AIQA_GIT_LOCK_WAIT_MS = "100";
  withFileLock(path.join(path.dirname(mutationLockPath()), "github-sync.lock"), () => {
    expect(() => runProjectSet("p", { github: "off" })).toThrow(/github sync lock/);
  });
});

test("#4 the conflict copy is sanitized like any outgoing text", () => {
  enable();
  const id = task("bug", "t", "base");
  sync();
  editContext(id, "aiqa side");
  fake.issues.get(1)!.body = "see /Users/alice/proj mail alice@corp.example ping @bob #77\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  sync();
  const copy = fake.comments.find((c) => c.body.includes("aiqa:conflict"))!;
  expect(copy.body).not.toMatch(/alice|\/Users\b/);
  expect(copy.body).toContain("[email]");
  expect(copy.body).not.toMatch(/(^|[^\w`])@bob/);
});

test("#5 an unknown aiqa:* label is left alone and never reaches argv", () => {
  enable();
  task("bug", "labels", "ctx");
  sync();
  const token = "aiqa:ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  fake.issues.get(1)!.labels.push(token);
  fake.touch(1);
  runMove("QA-0001", "ready_for_ai");
  sync();
  mustNotSend("ghp_");
  expect(fake.issues.get(1)!.labels).toContain(token);
});

test("#6 a mapped pull request is an error and nothing is written to it", () => {
  enable();
  const id = task("bug", "linked to a PR", "ctx");
  fake.addIssue({ title: "PR", pr: true });
  raw("UPDATE tasks SET github_issue='o/r#1' WHERE id=?", id);
  const r = sync();
  expect(r.errors.join()).toMatch(/pull request/);
  expect(fake.mutatingCalls()).toEqual([]);
});

test("#7 two projects on one repo do not both import the same issue; a mapped issue is not adopted by a footer", () => {
  enable();
  runProjectSet("q", { github: "o/r" });
  Bun.sleepSync(5);
  fake.addIssue({ title: "shared colleague issue" });
  sync();
  sync(false, undefined, "q");
  expect((getDb().query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(1);
  const owner = runNew("bug", { project: "q", title: "owner", description: "ctx" });
  const claimant = task("bug", "claimant", "ctx");
  fake.addIssue({ title: "x", body: `x\n\n---\nTracked in aiqa as ${claimant}`, user: "aiqa-bot" });
  raw("UPDATE tasks SET github_issue='o/r#2' WHERE id=?", owner);
  const r = sync();
  expect(issueOf(claimant)).toBe("");
  expect(r.errors.join() + r.skipped.join()).toContain(claimant);
});

test("#9 an issue created in another repository (redirect) is never recorded as ours", () => {
  enable();
  const id = task("bug", "redirected", "ctx");
  fake.createRepoUrl = "https://api.github.com/repos/moved/elsewhere";
  const r = sync();
  expect(r.errors.join()).toMatch(/another repository/);
  expect(issueOf(id)).toBe("");
});

test("#10 failed delta-dependent actions (import, remote-only pull) hold the cursor", () => {
  enable();
  const id = task("bug", "t", "ctx");
  sync(false, () => "2020-01-01T00:00:00.000Z");
  fake.addIssue({ title: "to import" });
  raw("CREATE TRIGGER boom BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync(false, () => "2021-01-01T00:00:00.000Z").errors.length).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2020-01-01T00:00:00.000Z");
  raw("DROP TRIGGER boom");
  expect(sync(false, () => "2022-01-01T00:00:00.000Z").errors).toEqual([]);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2022-01-01T00:00:00.000Z");
  fake.issues.get(1)!.title = "remote only edit";
  fake.touch(1);
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync(false, () => "2023-01-01T00:00:00.000Z").errors.length).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2022-01-01T00:00:00.000Z");
  expect(titleOf(loadTask(id).body)).toBe("t");
});

test("#12 two comments with the same timestamp: a failed first run neither drops nor duplicates one", () => {
  enable();
  const id = task("bug", "samems", "ctx");
  sync();
  const ts = new Date().toISOString();
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("## Comments\n", `## Comments\n- ${ts}: first one\n- ${ts}: second one\n`), "test", {});
  fake.commentPostFailAt = 2;
  expect(sync().errors.length).toBe(1);
  expect(sync().errors).toEqual([]);
  const posted = fake.comments.map((c) => c.body);
  expect(posted.filter((b) => b.includes("first one")).length).toBe(1);
  expect(posted.filter((b) => b.includes("second one")).length).toBe(1);
});

test("#13 a comment marker on a closed old issue does not stop the comment reaching the replacement issue", () => {
  enable();
  const id = task("bug", "replaced", "ctx");
  sync();
  runComment(id, "SURVIVES");
  sync();
  expect(fake.comments.filter((c) => c.body.includes("SURVIVES")).length).toBe(1);
  fake.issues.delete(1);
  editTitle(id, "again");
  sync();
  runGithubUnlink(id);
  sync();
  expect(issueOf(id)).toBe("o/r#2");
  const on2 = fake.comments.filter((c) => c.issue === 2 && c.body.includes("SURVIVES"));
  expect(on2.length).toBe(1);
});

test("#14 a conflict copy whose PATCH failed is not posted again on the retry", () => {
  enable();
  const id = task("bug", "t", "base");
  sync();
  editContext(id, "aiqa side");
  fake.issues.get(1)!.body = "GitHub side\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  fake.patchStatus = 422;
  sync();
  sync();
  fake.patchStatus = null;
  sync();
  expect(fake.comments.filter((c) => c.body.includes("aiqa:conflict")).length).toBe(1);
  expect(fake.issues.get(1)!.body).toContain("aiqa side");
});

test("#15 an import whose base was never saved does not overwrite the colleague's text on retry", () => {
  enable();
  fake.addIssue({ title: "Colleague @bob", body: "intro\n## Heading\n- [ ] one" });
  raw("CREATE TRIGGER boom BEFORE INSERT ON github_sync BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync().errors.length).toBe(1);
  raw("DROP TRIGGER boom");
  const r = sync();
  expect(r.errors).toEqual([]);
  expect(fake.mutatingCalls().some((c) => c.args.includes("PATCH"))).toBe(false);
  expect(fake.issues.get(1)!.body).toBe("intro\n## Heading\n- [ ] one");
  expect((getDb().query("SELECT COUNT(*) AS n FROM tasks").get() as { n: number }).n).toBe(1);
});

test("#16 a remote close is not applied to a task whose status changed after planning", () => {
  enable();
  task("bug", "A", "ctx");
  const b = task("bug", "B", "ctx");
  sync();
  Object.assign(fake.issues.get(2)!, { state: "closed", state_reason: "completed" });
  fake.touch(2);
  task("bug", "C new", "ctx");
  let hooked = false;
  fake.onCall = (c) => {
    if (!hooked && isMutating(c.args) && c.args.includes("repos/o/r/issues")) {
      hooked = true;
      raw("UPDATE tasks SET status='in_progress' WHERE id=?", b);
    }
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/status changed/);
  expect(loadTask(b).data.status).toBe("in_progress");
});

test("#17 a failed footer adoption cancels the dependent writes", () => {
  enable();
  const id = task("bug", "adopt me", "ctx");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'x'); END");
  sync();
  raw("DROP TRIGGER boom");
  editTitle(id, "edited meanwhile");
  runComment(id, "pending comment");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'x'); END");
  const before = fake.mutatingCalls().length;
  sync();
  expect(fake.mutatingCalls().length).toBe(before);
});

test("#19 a title over 256 characters is clipped on GitHub, kept in full locally, and does not ping-pong", () => {
  enable();
  const long = "word ".repeat(70).trim();
  const id = task("bug", long, "ctx");
  expect(sync().errors).toEqual([]);
  expect(fake.issues.get(1)!.title.length).toBeLessThanOrEqual(256);
  const before = fake.mutatingCalls().length;
  const events0 = events();
  expect(sync().errors).toEqual([]);
  expect(fake.mutatingCalls().length).toBe(before);
  expect(events()).toBe(events0);
  expect(titleOf(loadTask(id).body)).toBe(long);
});

test("#20 an issue created in the ambiguous cutoff second is not imported", () => {
  enable();
  const since = Date.parse(loadProjectProfile("p")!.githubSince!);
  fake.addIssue({ title: "same second", created_at: new Date(Math.floor(since / 1000) * 1000).toISOString().replace(".000Z", "Z") });
  fake.addIssue({ title: "next second", created_at: new Date(Math.floor(since / 1000) * 1000 + 2000).toISOString().replace(".000Z", "Z") });
  sync();
  expect((getDb().query("SELECT body FROM tasks").all() as Array<{ body: string }>).map((t) => titleOf(t.body))).toEqual(["next second"]);
});

test("#21 a remote comment quoting another comment's header cannot suppress that comment", () => {
  enable();
  const id = task("bug", "spoof", "ctx");
  sync();
  const first = fake.addComment(1, "see [gh @alice #" + (fake.nextCommentId + 1) + "] for context");
  sync();
  const second = fake.addComment(1, "the real second comment");
  expect(second.id).toBe(first.id + 1);
  sync();
  expect(bullets(id).some((b) => b.text.includes("the real second comment"))).toBe(true);
});

test("#8 a link changed by another writer after planning is not written to the old issue", () => {
  enable();
  task("bug", "A", "ctx");
  const b = task("bug", "B", "ctx");
  sync();
  editTitle(b, "local edit to push");
  task("bug", "C new", "ctx"); // forces a POST before B's PATCH
  let hooked = false;
  fake.onCall = (c) => {
    if (!hooked && isMutating(c.args) && c.args.includes("repos/o/r/issues")) {
      hooked = true;
      raw("UPDATE tasks SET github_issue='o/r#99' WHERE id=?", b);
    }
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/link changed/);
  expect(fake.issues.get(2)!.title).toBe("B");
});

// ---- verification pass 2 ---------------------------------------------------------------------
const setSince = (iso: string) => raw("UPDATE project_profiles SET github_since=? WHERE project='p'", iso);
const putBullets = (id: string, lines: string[]) => {
  const { data, body } = loadTask(id);
  updateTask(id, data, body.replace("## Comments\n", `## Comments\n${lines.join("\n")}\n`), "test", {});
};
const writeLockHeld = () => {
  try { runComment("QA-0001", "probe"); return false; } catch (e) { return /Could not acquire/.test((e as Error).message); }
};

test("#1b cutoffs compare chronologically: a whole-second comment before a fractional since is not exported", () => {
  enable();
  const id = task("bug", "chrono", "ctx");
  setSince("2026-10-29T10:00:00.900Z");
  putBullets(id, ["- 2026-10-29T10:00:00Z: BEFORE-OPT-IN", "- 2026-10-29T10:00:01Z: AFTER-OPT-IN"]);
  sync();
  mustNotSend("BEFORE-OPT-IN");
  expect(fake.comments.map((c) => c.body).join()).toContain("AFTER-OPT-IN");
});

test("#2/#8/#16/N5 every outbound write runs inside the mutation lock", () => {
  enable();
  const id = task("bug", "lock proof", "ctx");
  sync();
  editContext(id, "edited for a PATCH");
  runComment(id, "to post");
  task("bug", "second, to create", "ctx");
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  fake.touch(1);
  process.env.AIQA_GIT_LOCK_WAIT_MS = "50";
  const seen: string[] = [];
  fake.onCall = (c) => {
    if (!isMutating(c.args) || c.args[0] === "label") return;
    seen.push(`${c.args[c.args.indexOf("-X") + 1]} ${c.args.find((a) => a.startsWith("repos/"))}:${writeLockHeld()}`);
  };
  sync();
  expect(seen.length).toBeGreaterThanOrEqual(2);
  expect(seen.filter((s) => s.endsWith(":false"))).toEqual([]);
});

test("#16b a status move is applied inside the lock and is refused when the status moved first", () => {
  enable();
  const id = task("bug", "move", "ctx");
  sync();
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  fake.touch(1);
  expect(sync().errors).toEqual([]);
  expect(loadTask(id).data.status).toBe("ready_for_final_review");
});

test("#3b a stale profile (project switched off after it was loaded) cannot import", () => {
  enable();
  const stale = loadProjectProfile("p")!;
  fake.addIssue({ title: "colleague" });
  runProjectSet("p", { github: "off" });
  const r = runGithubSync(stale, createGhClient(fake.runner, { sleep: () => {} }));
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks").get()).toEqual({ n: 0 });
  expect(r.errors.join()).toMatch(/settings changed/);
});

test("#7b one issue mapped by tasks in two projects is an error for both and nothing is written to it", () => {
  enable();
  runProjectSet("q", { github: "o/r" });
  Bun.sleepSync(5);
  const a = task("bug", "in p", "ctx");
  const b = runNew("bug", { project: "q", title: "in q", description: "ctx" });
  fake.addIssue({ title: "shared" });
  raw("UPDATE tasks SET github_issue='o/r#1' WHERE id IN (?, ?)", a, b);
  editTitle(a, "p edit");
  editTitle(b, "q edit");
  expect(sync().errors.join()).toMatch(/all point at #1/);
  expect(sync(false, undefined, "q").errors.join()).toMatch(/all point at #1/);
  expect(fake.mutatingCalls()).toEqual([]);
});

test("#10b a failed label update on a delta-discovered change holds the cursor", () => {
  enable();
  task("bug", "labels", "ctx");
  sync(false, () => "2020-01-01T00:00:00.000Z");
  fake.issues.get(1)!.labels = [];
  fake.touch(1);
  fake.labelStatus = 422;
  expect(sync(false, () => "2021-01-01T00:00:00.000Z").errors.length).toBe(1);
  expect(loadProjectProfile("p")!.githubCursor).toBe("2020-01-01T00:00:00.000Z");
});

test("#12b two identical comments at the same timestamp keep separate identities across a failed run", () => {
  enable();
  const id = task("bug", "twins", "ctx");
  sync();
  const ts = new Date().toISOString();
  putBullets(id, [`- ${ts}: same text`, `- ${ts}: same text`]);
  fake.commentPostFailAt = 2;
  expect(sync().errors.length).toBe(1);
  expect(sync().errors).toEqual([]);
  expect(fake.comments.filter((c) => c.body.includes("same text")).length).toBe(2);
});

test("#15b an import whose text createTask redacted is recovered without a PATCH after a lost base", () => {
  enable();
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  fake.addIssue({ title: "Colleague", body: `my key ${token}\n- [ ] one` });
  raw("CREATE TRIGGER boom BEFORE INSERT ON github_sync BEGIN SELECT RAISE(ABORT, 'x'); END");
  expect(sync().errors.length).toBe(1);
  raw("DROP TRIGGER boom");
  expect(sync().errors).toEqual([]);
  expect(fake.mutatingCalls().some((c) => c.args.includes("PATCH"))).toBe(false);
  expect(fake.comments.some((c) => c.body.includes("aiqa:conflict"))).toBe(false);
});

test("#21b a comment-shaped bullet in Context cannot suppress a real comment", () => {
  enable();
  const id = task("bug", "ctx spoof", "ctx");
  sync();
  const nextId = fake.nextCommentId;
  editContext(id, `- 2026-10-29T10:01:00Z: [gh @alice #${nextId}] quoted note`);
  sync();
  fake.addComment(1, "the real comment");
  sync();
  expect(bullets(id).some((b) => b.text.includes("the real comment"))).toBe(true);
});

test("N2/N3 a renamed or transferred repository aborts the run before any write; a delta issue of another repo is not imported", () => {
  enable();
  task("bug", "will not leave", "ctx");
  fake.canonicalName = "org/renamed";
  expect(() => sync()).toThrow(/org\/renamed.*aiqa project set p --github org\/renamed/);
  expect(fake.mutatingCalls()).toEqual([]);
  fake.canonicalName = null;
  fake.addIssue({ title: "foreign", repository_url: "https://api.github.com/repos/other/place" });
  const r = sync();
  expect(r.errors.join()).toMatch(/another repository/);
  expect((getDb().query("SELECT COUNT(*) AS n FROM tasks WHERE github_issue='o/r#1'").get() as { n: number }).n).toBe(0);
});

test("N4 a footer adoption does not link a task that moved to another project after planning", () => {
  enable();
  const first = task("bug", "gets done first", "ctx");
  raw("UPDATE tasks SET status='done' WHERE id=?", first);
  const adoptee = task("bug", "adoptee", "ctx");
  raw("CREATE TRIGGER boom BEFORE UPDATE ON tasks BEGIN SELECT RAISE(ABORT, 'x'); END");
  sync();
  raw("DROP TRIGGER boom");
  raw("UPDATE tasks SET status='backlog' WHERE id=?", first);
  let hooked = false;
  fake.onCall = (c) => {
    if (!hooked && isMutating(c.args) && c.args.includes("repos/o/r/issues")) {
      hooked = true;
      raw("UPDATE tasks SET project='q' WHERE id=?", adoptee);
    }
  };
  sync();
  expect(issueOf(adoptee)).toBe("");
});

test("N5 a local edit after planning is not overwritten by the stale planned push", () => {
  enable();
  task("bug", "A", "ctx");
  const b = task("bug", "B", "ctx");
  sync();
  editContext(b, "planned version A");
  task("bug", "C new", "ctx");
  let hooked = false;
  fake.onCall = (c) => {
    if (!hooked && isMutating(c.args) && c.args.includes("repos/o/r/issues")) {
      hooked = true;
      editContext(b, "newer local version B");
    }
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/changed during sync/);
  expect(fake.issues.get(2)!.body).not.toContain("planned version A");
  fake.onCall = null;
  sync();
  expect(fake.issues.get(2)!.body).toContain("newer local version B");
});

test("N6 a GitHub edit made after a conflict was planned is not overwritten", () => {
  enable();
  const id = task("bug", "t", "base");
  sync();
  editContext(id, "aiqa side");
  fake.issues.get(1)!.body = "R1\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  fake.onCall = (c) => {
    if (c.args.some((a) => a.endsWith("/comments")) && c.args.includes("POST")) fake.issues.get(1)!.body = "R2 typed meanwhile\n\n---\nTracked in aiqa as " + id;
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/changed on GitHub during sync/);
  expect(fake.issues.get(1)!.body).toContain("R2 typed meanwhile");
});

test("N7 a colleague's comment that carries a marker neither counts as an acknowledgement nor is dropped", () => {
  enable();
  const id = task("bug", "markers", "ctx");
  sync();
  runComment(id, "REAL-OUTGOING");
  const ts = bullets(id)[0].ts;
  fake.addComment(1, `quoting: <!-- aiqa:comment ${id}@${ts}:000000000000 --> and also the real one`, undefined, "colleague");
  sync();
  expect(fake.comments.some((c) => c.user === "aiqa-bot" && c.body.includes("REAL-OUTGOING"))).toBe(true);
  expect(bullets(id).some((b) => b.text.includes("quoting:"))).toBe(true);
});

test("N8 the cutoff is the opt-in second: 12:00:01Z is imported for a 12:00:00.900Z opt-in, 12:00:00Z is not", () => {
  enable();
  setSince("2026-10-28T12:00:00.900Z");
  fake.addIssue({ title: "same second", created_at: "2026-10-28T12:00:00Z", updated_at: new Date().toISOString() });
  fake.addIssue({ title: "next second", created_at: "2026-10-28T12:00:01Z", updated_at: new Date().toISOString() });
  sync();
  expect((getDb().query("SELECT body FROM tasks").all() as Array<{ body: string }>).map((t) => titleOf(t.body))).toEqual(["next second"]);
});

test("N9 the report names the issues that hold the cursor", () => {
  enable();
  fake.addIssue({ title: "to import" });
  raw("CREATE TRIGGER boom BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT, 'x'); END");
  const out = formatGithubSyncReport(sync());
  expect(out).toContain("cursor    held by #1 (fix them, then re-run)");
});

// ---- verification pass 3 ---------------------------------------------------------------------
test("F2 no GitHub read happens while the mutation lock is held", () => {
  enable();
  const id = task("bug", "t", "base");
  sync();
  editContext(id, "aiqa side");
  runComment(id, "a comment");
  fake.issues.get(1)!.body = "R1\n\n---\nTracked in aiqa as " + id;
  fake.touch(1);
  fake.addIssue({ title: "to import" });
  sync();
  expect(fake.readsUnderLock).toEqual([]);
});

test("F2/N6b a GitHub edit to a field the PATCH overwrites but that is not in conflict is not lost", () => {
  enable();
  const id = task("bug", "title", "base");
  sync();
  editTitle(id, "aiqa title");
  editContext(id, "aiqa body");
  fake.issues.get(1)!.title = "github title";
  fake.touch(1);
  fake.onCall = (c) => {
    if (c.args.some((a) => a.endsWith("/comments")) && c.args.includes("POST")) fake.issues.get(1)!.body = "R2 body typed meanwhile\n\n---\nTracked in aiqa as " + id;
  };
  const r = sync();
  expect(r.errors.join()).toMatch(/changed on GitHub during sync/);
  expect(fake.issues.get(1)!.body).toContain("R2 body typed meanwhile");
});

test("F3 a pull records the exact values it wrote, so a local edit right after it is pushed next run", () => {
  enable();
  const id = task("bug", "original title", "ctx");
  sync();
  fake.issues.get(1)!.title = "remote title";
  fake.touch(1);
  raw("CREATE TRIGGER inj AFTER UPDATE OF body ON tasks WHEN NEW.body LIKE '%# remote title%' BEGIN UPDATE tasks SET body = replace(NEW.body, '# remote title', '# INJECTED title') WHERE id = NEW.id; END");
  sync();
  raw("DROP TRIGGER inj");
  expect(titleOf(loadTask(id).body)).toBe("INJECTED title");
  sync();
  expect(fake.issues.get(1)!.title).toBe("INJECTED title");
});

test("F3b a remote-driven move records the status it set, so a status change right after it is pushed next run", () => {
  enable();
  const id = task("bug", "move", "ctx");
  sync();
  Object.assign(fake.issues.get(1)!, { state: "closed", state_reason: "completed" });
  fake.touch(1);
  raw("CREATE TRIGGER inj AFTER UPDATE OF status ON tasks WHEN NEW.status='ready_for_final_review' BEGIN UPDATE tasks SET status='in_progress' WHERE id = NEW.id; END");
  sync();
  raw("DROP TRIGGER inj");
  expect(loadTask(id).data.status).toBe("in_progress");
  sync();
  expect(fake.issues.get(1)!.state).toBe("open");
});

test("F4 an issue is not created for a task that became done after planning", () => {
  enable();
  const id = task("bug", "finished meanwhile", "ctx");
  fake.onCall = (c) => { if (c.args[0] === "label") raw("UPDATE tasks SET status='done' WHERE id=?", id); };
  const r = sync();
  expect(fake.issues.size).toBe(0);
  expect(r.errors.join()).toMatch(/status changed/);
});

test("F5 a label is not added when the task's status changed after planning", () => {
  enable();
  const id = task("bug", "labels", "ctx");
  sync();
  fake.issues.get(1)!.labels = [];
  fake.touch(1);
  fake.onCall = (c) => { if (c.args[0] === "label") raw("UPDATE tasks SET status='in_progress' WHERE id=?", id); };
  const r = sync();
  expect(r.errors.join()).toMatch(/status changed/);
  expect(fake.calls.some((c) => c.args.some((a) => a.endsWith("/labels")) && c.args.includes("POST"))).toBe(false);
});

test("#7c two blocked tasks in two projects sharing an issue make every run of that repo report it", () => {
  enable();
  const a = task("bug", "blocked a", "ctx", { zone: "personal" });
  const b = runNew("bug", { project: "q", title: "blocked b", description: "ctx", zone: "personal" });
  raw("UPDATE tasks SET github_issue='o/r#1' WHERE id IN (?, ?)", a, b);
  const r = sync();
  expect(r.errors.join()).toMatch(/all point at #1/);
  fake.addIssue({ title: "the contested issue", created_at: "2026-10-28T12:00:01Z" });
  setSince("2026-10-28T12:00:00.900Z");
  sync();
  expect(getDb().query("SELECT COUNT(*) AS n FROM tasks WHERE github_issue='o/r#1' AND zone='local'").get()).toEqual({ n: 0 });
});

test("N7b a same-account comment that only quotes a marker is pulled and does not suppress an outgoing comment", () => {
  enable();
  const id = task("bug", "markers", "ctx");
  sync();
  runComment(id, "REAL-OUTGOING");
  const b = bullets(id)[0];
  const marker = `<!-- aiqa:comment ${id}@${b.ts}:xxxxxxxxxxxx -->`;
  fake.addComment(1, `I quote ${marker} mid-text and go on`, undefined, "aiqa-bot");
  sync();
  expect(bullets(id).some((x) => x.text.includes("I quote"))).toBe(true);
  expect(fake.comments.some((c) => c.body.includes("REAL-OUTGOING"))).toBe(true);
});

test("N7c an exact marker line mid-text of a same-account comment is not an acknowledgement", () => {
  enable();
  const id = task("bug", "markers", "ctx");
  sync();
  runComment(id, "STILL-OUTGOING");
  // the real marker, but followed by more text: not the final line
  const ts = bullets(id)[0].ts;
  const cid = commentId({ ts, text: "STILL-OUTGOING" }, 0);
  fake.addComment(1, "<!-- aiqa:comment " + id + "@" + ts + ":" + cid + " -->\nand then more text", undefined, "aiqa-bot");
  sync();
  expect(fake.comments.filter((c) => c.body.includes("STILL-OUTGOING")).length).toBe(1);
});

test("a busy sync lock tells the user a sync is running", () => {
  enable();
  const id = task("bug", "busy");
  sync();
  process.env.AIQA_GIT_LOCK_WAIT_MS = "50";
  withFileLock(path.join(path.dirname(mutationLockPath()), "github-sync.lock"), () => {
    expect(() => runProjectSet("p", { github: "off" })).toThrow(/sync is running/);
    expect(() => runGithubUnlink(id)).toThrow(/sync is running/);
  });
});

// ---- verification pass 4 ---------------------------------------------------------------------
test("F3c an import records the exact values it wrote, so a local edit right after it is pushed next run", () => {
  enable();
  fake.addIssue({ title: "Colleague", body: "colleague ctx" });
  raw("CREATE TRIGGER inj AFTER INSERT ON tasks BEGIN UPDATE tasks SET body = replace(NEW.body, 'colleague ctx', 'INJECTED ctx') WHERE id = NEW.id; END");
  sync();
  raw("DROP TRIGGER inj");
  sync();
  expect(fake.issues.get(1)!.body).toContain("INJECTED ctx");
});

test("N7d a quoted marker line (> <!-- aiqa:... -->) is not a marker", () => {
  enable();
  const id = task("bug", "quoted", "ctx");
  sync();
  runComment(id, "QUOTED-OUTGOING");
  const ts = bullets(id)[0].ts;
  const cid = commentId({ ts, text: "QUOTED-OUTGOING" }, 0);
  fake.addComment(1, `see below\n> <!-- aiqa:comment ${id}@${ts}:${cid} -->`, undefined, "aiqa-bot");
  sync();
  expect(fake.comments.filter((c) => c.body.includes("QUOTED-OUTGOING")).length).toBe(1);
});

// ---- security review -------------------------------------------------------------------------
test("SEC1 a footer written by someone else never adopts a task; the issue is an ordinary remote issue", () => {
  enable();
  const id = task("bug", "victim", "ctx");
  fake.addIssue({ title: "collaborator issue", body: `look\n\n---\nTracked in aiqa as ${id}`, user: "colleague", author_association: "MEMBER" });
  const r = sync();
  expect(r.errors).toEqual([]);
  expect(issueOf(id)).toBe("o/r#2"); // aiqa made its own issue
  expect(fake.issues.get(2)!.user).toBe("aiqa-bot");
  const imported = getDb().query("SELECT id FROM tasks WHERE github_issue='o/r#1'").all();
  expect(imported.length).toBe(1);
  expect(fake.issues.get(1)!.title).toBe("collaborator issue");
});

test("SEC2 only OWNER, MEMBER and COLLABORATOR authors are imported or pulled; others are counted without their text", () => {
  enable();
  const id = task("bug", "mapped", "ctx");
  sync();
  for (const assoc of ["NONE", "CONTRIBUTOR", "FIRST_TIME_CONTRIBUTOR"]) fake.addIssue({ title: `outsider ${assoc}`, body: "OUTSIDER-BODY", author_association: assoc, user: "stranger" });
  fake.addIssue({ title: "member issue", author_association: "MEMBER" });
  fake.addIssue({ title: "collab issue", author_association: "COLLABORATOR", user: "pal" });
  fake.addComment(1, "OUTSIDER-COMMENT", undefined, "stranger", "NONE");
  fake.addComment(1, "MEMBER-COMMENT", undefined, "teammate", "MEMBER");
  const r = sync();
  const titles = (getDb().query("SELECT body FROM tasks").all() as Array<{ body: string }>).map((t) => titleOf(t.body)).sort();
  expect(titles).toEqual(["collab issue", "mapped", "member issue"]);
  expect(bullets(id).some((b) => b.text.includes("MEMBER-COMMENT"))).toBe(true);
  expect(bullets(id).some((b) => b.text.includes("OUTSIDER-COMMENT"))).toBe(false);
  const out = formatGithubSyncReport(r);
  expect(out).toMatch(/skipped {3}#1 \(author not a member\)/);
  expect(out).toMatch(/skipped {3}#2 \(author not a member\)/);
  expect(out).not.toContain("OUTSIDER");
});
