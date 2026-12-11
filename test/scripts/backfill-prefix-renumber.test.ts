import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { dbPath, tasksDir, workspaceRoot } from "../../src/core/paths";
import { runProjectSet } from "../../src/commands/project";
import { createTask, setParent } from "../../src/core/store";
import { showTaskJson } from "../../src/commands/show";
import { runBackfill } from "../../scripts/backfill-prefix-renumber";

function git(dir: string, args: string[]) {
  const result = Bun.spawnSync(["git", "-C", dir, ...args]);
  return new TextDecoder().decode(result.stdout).trim();
}

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-backfill-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function seedTask(project: string, body = "body", role: "task" | "epic" = "task") {
  const id = createTask(

    {
      type: "bug",
      project,
      status: "backlog",
      risk: "low",
      priority: 100,
      repo: "",
      branch: "",
      commit: "",
      pr: "",
      linear_id: "",
      github_issue: "",
      role,
      regression_required: "false",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    body,
    {}
  );
  return id;
}

test("dry run makes zero writes and reports affected counts", () => {
  // legacy tasks created BEFORE the project ever gets a prefix -> real QA-#### ids
  const parentId = seedTask("titan", "body", "epic");
  const childId = seedTask("titan");
  expect(parentId).toMatch(/^QA-\d{4}$/);
  setParent(childId, parentId);

  runProjectSet("titan", { prefix: "TAIL" });

  const before = fs.statSync(dbPath()).mtimeMs;
  const beforeFiles = fs.readdirSync(tasksDir()).sort();

  const result = runBackfill({ execute: false });

  expect(result.executed).toBe(false);
  expect(Object.keys(result.mapping).sort()).toEqual([childId, parentId].sort());
  expect(result.affected["tasks.id"]).toBe(2);
  expect(result.affected["tasks.parent_id"]).toBe(1);

  expect(fs.statSync(dbPath()).mtimeMs).toBe(before);
  expect(fs.readdirSync(tasksDir()).sort()).toEqual(beforeFiles);
});

test("execute renumbers tasks, rewrites parent_id, and renames markdown with frontmatter updated", () => {
  const parentId = seedTask("titan", "body", "epic");
  const childId = seedTask("titan");
  const db = getDb();
  setParent(childId, parentId);

  runProjectSet("titan", { prefix: "TAIL" });

  // real git repo so the markdown rename goes through `git mv`
  git(tmpHome, ["init", "-q"]);
  git(tmpHome, ["config", "user.email", "t@example.com"]);
  git(tmpHome, ["config", "user.name", "Test"]);
  git(tmpHome, ["add", "-A"]);
  git(tmpHome, ["commit", "-q", "-m", "seed"]);

  const result = runBackfill({ execute: true });
  expect(result.executed).toBe(true);
  expect(result.backupPath).not.toBeNull();
  expect(fs.existsSync(result.backupPath!)).toBe(true);

  const newParentId = result.mapping[parentId];
  const newChildId = result.mapping[childId];
  expect(newParentId).toMatch(/^TAIL-\d{4}$/);
  expect(newChildId).toMatch(/^TAIL-\d{4}$/);

  // old ids gone, new ids resolve
  expect(() => showTaskJson(parentId)).toThrow();
  const shown = showTaskJson(newChildId);
  expect(shown.data.id).toBe(newChildId);
  expect(shown.data.parent_id).toBe(newParentId);

  // markdown renamed + frontmatter rewritten
  expect(fs.existsSync(path.join(tasksDir(), `${newParentId}.md`))).toBe(true);
  expect(fs.existsSync(path.join(tasksDir(), `${parentId}.md`))).toBe(false);
  const childMd = fs.readFileSync(path.join(tasksDir(), `${newChildId}.md`), "utf8");
  expect(childMd).toContain(`id: ${newChildId}`);
  expect(childMd).toContain(`parent_id: ${newParentId}`);

  // referential integrity: no dangling parent_id
  const dangling = db
    .query("SELECT COUNT(*) AS c FROM tasks WHERE parent_id IS NOT NULL AND parent_id NOT IN (SELECT id FROM tasks)")
    .get() as { c: number };
  expect(dangling.c).toBe(0);

  // mapping file written
  const mappingOnDisk = JSON.parse(fs.readFileSync(path.join(workspaceRoot(), "backfill-id-mapping.json"), "utf8"));
  expect(mappingOnDisk[parentId]).toBe(newParentId);
});

test("continuation: never reissues a number already allocated to a live post-feature task", () => {
  // legacy task created before the prefix existed
  const legacyId = seedTask("titan");
  expect(legacyId).toMatch(/^QA-\d{4}$/);

  runProjectSet("titan", { prefix: "TAIL" });

  // a task created AFTER --prefix was set, BEFORE the backfill ever runs -- already allocates TAIL-0001
  const liveId = seedTask("titan");
  expect(liveId).toMatch(/^TAIL-\d{4}$/);

  const result = runBackfill({ execute: true });
  const newLegacyId = result.mapping[legacyId];
  expect(newLegacyId).toBeDefined();
  expect(newLegacyId).not.toBe(liveId); // never collides with the id already handed out live

  // the counter now sits past both
  const db = getDb();
  const row = db.query("SELECT next_seq FROM id_counters WHERE prefix='TAIL'").get() as { next_seq: number };
  const highestUsed = Math.max(Number(newLegacyId!.split("-")[1]), Number(liveId.split("-")[1]));
  expect(row.next_seq).toBeGreaterThan(highestUsed);
});

test("a project with no prefix set is left completely untouched", () => {
  const id = seedTask("other");
  runProjectSet("other", { repo: "/x" }); // no --prefix

  const result = runBackfill({ execute: true });
  expect(result.mapping[id]).toBeUndefined();
  expect(showTaskJson(id).data.id).toBe(id); // old id still resolves, untouched
});

test("free-text ids are rewritten in task bodies, left alone when unmapped, and events.detail (the audit ledger) is never touched", () => {
  const a = seedTask("titan", "plain body");
  const b = seedTask("titan", "plain body");
  const c = seedTask("titan", "plain body");
  runProjectSet("titan", { prefix: "TAIL" });

  const db = getDb();
  // prose reference to a mapped id, plus an unmapped id, plus a near-miss that must NOT match
  db.query("UPDATE tasks SET body = $b WHERE id = $id").run({
    $b: `see ${a} for context, also QA-9999 and X${a}`,
    $id: b,
  });
  // events.detail is a historical audit ledger (out of scope, see FREE_TEXT_COLUMNS' own comment)
  // and must survive byte-for-byte even though it embeds the very id being renumbered.
  db.query(
    "INSERT INTO events (at, command, task_id, detail) VALUES ('2026-01-01T00:00:00Z', 'note', $t, $d)"
  ).run({
    $t: c,
    $d: JSON.stringify({ note: `blocked by ${a}` }),
  });

  const result = runBackfill({ execute: true });
  const newA = result.mapping[a]!;
  expect(newA).toMatch(/^TAIL-\d{4}$/);

  const bodyRow = db.query("SELECT body FROM tasks WHERE id = $id").get({ $id: result.mapping[b]! }) as {
    body: string;
  };
  expect(bodyRow.body).toBe(`see ${newA} for context, also QA-9999 and X${a}`);

  const evRow = db
    .query("SELECT detail FROM events WHERE command='note' AND detail LIKE '%blocked by%'")
    .get() as { detail: string };
  const parsed = JSON.parse(evRow.detail);
  expect(parsed.note).toBe(`blocked by ${a}`); // unchanged: events.detail is excluded from rewriting

  const unmappedTotal = Object.values(result.freeTextRewrite.unmapped).reduce((x, y) => x + y, 0);
  expect(unmappedTotal).toBeGreaterThan(0);
});

test("dry run reports free-text counts without writing", () => {
  const a = seedTask("titan", "plain body");
  const b = seedTask("titan", `see ${a}`);
  runProjectSet("titan", { prefix: "TAIL" });

  const result = runBackfill({ execute: false });
  expect(result.executed).toBe(false);
  expect(result.freeTextRewrite.replaced["tasks.body"]).toBeGreaterThan(0);

  // nothing changed on disk or in the DB
  expect(showTaskJson(a).data.id).toBe(a);
  const row = getDb().query("SELECT body FROM tasks WHERE id = $id").get({ $id: b }) as { body: string };
  expect(row.body).toContain(a);
});
