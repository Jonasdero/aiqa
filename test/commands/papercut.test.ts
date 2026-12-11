import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  runPapercutAdd,
  runPapercutList,
  runPapercutResolve,
  runPapercutIgnore,
  runPapercutPromote,
  runPapercutDigest,
  formatPapercutLine,
} from "../../src/commands/papercut";
import { loadTask } from "../../src/core/store";
import { getDb } from "../../src/core/db";
import { papercutAgeDays } from "../../src/core/papercut";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-papercut-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("add creates a papercut with defaults and lists it", () => {
  const id = runPapercutAdd({ category: "tool-failure", message: "bun test hung for 5 minutes", project: "aiqa" });
  expect(id).toBe("PC-0001");
  const list = runPapercutList();
  expect(list.length).toBe(1);
  expect(list[0].id).toBe(id);
  expect(list[0].source).toBe("human");
  expect(list[0].status).toBe("open");
  expect(list[0].project).toBe("aiqa");
});

test("throws when --project is missing", () => {
  expect(() =>
    runPapercutAdd({ category: "tool-failure", message: "bun test hung for 5 minutes" })
  ).toThrow("--project is required");
});

test("list filters by status and project", () => {
  const a = runPapercutAdd({ category: "setup", message: "npm install is flaky", project: "photon" });
  const b = runPapercutAdd({ category: "workflow", message: "unclear which branch to use", project: "aiqa" });
  runPapercutResolve(a, "fixed the flakiness");

  expect(runPapercutList({ status: "open" }).map((p) => p.id)).toEqual([b]);
  expect(runPapercutList({ project: "photon" }).map((p) => p.id)).toEqual([a]);
  expect(runPapercutList({ status: "resolved", project: "photon" }).map((p) => p.id)).toEqual([a]);
});

test("resolve marks a papercut resolved with a resolution", () => {
  const id = runPapercutAdd({ category: "documentation", message: "README is stale", project: "aiqa" });
  runPapercutResolve(id, "updated README");
  const [p] = runPapercutList();
  expect(p.status).toBe("resolved");
  expect(p.resolution).toBe("updated README");
});

test("ignore marks a separate papercut ignored with a resolution", () => {
  const id = runPapercutAdd({ category: "misleading-error", message: "error message was confusing", project: "aiqa" });
  runPapercutIgnore(id, "not worth fixing");
  const [p] = runPapercutList();
  expect(p.status).toBe("ignored");
  expect(p.resolution).toBe("not worth fixing");
});

test("promote creates a real aiqa task carrying the papercut's message and suspected cause, and marks the papercut promoted", () => {
  const id = runPapercutAdd({
    category: "flaky-command",
    message: "aiqa list sometimes hangs",
    "suspected-cause": "stale sqlite lock file",
    project: "aiqa",
  });
  const newTaskId = runPapercutPromote(id, { type: "bug" });
  const { data, body } = loadTask(newTaskId);
  expect(data.project).toBe("aiqa");
  expect(data.type).toBe("bug");
  expect(body).toContain("aiqa list sometimes hangs");
  expect(body).toContain("stale sqlite lock file");
  expect(body).toContain(`Promoted from papercut ${id}.`);

  const [p] = runPapercutList();
  expect(p.status).toBe("promoted");
  expect(p.aiqaTaskId).toBe(newTaskId);
});

test("promote derives a title from the message and truncates long messages", () => {
  const longMessage = "x".repeat(100);
  const id = runPapercutAdd({ category: "workflow", message: longMessage, project: "aiqa" });
  const newTaskId = runPapercutPromote(id);
  const { body } = loadTask(newTaskId);
  const titleLine = body.split("\n")[0];
  expect(titleLine.length).toBeLessThan(longMessage.length);
  expect(titleLine).toContain("…");
});

test("resolve/ignore/promote throw a not-found error for a bogus id", () => {
  expect(() => runPapercutResolve("PC-9999")).toThrow("Papercut not found: PC-9999");
  expect(() => runPapercutIgnore("PC-9999")).toThrow("Papercut not found: PC-9999");
  expect(() => runPapercutPromote("PC-9999")).toThrow("Papercut not found: PC-9999");
});

test("resolving an already-resolved papercut throws a clear error", () => {
  const id = runPapercutAdd({ category: "setup", message: "already handled once", project: "aiqa" });
  runPapercutResolve(id);
  expect(() => runPapercutResolve(id)).toThrow(`Papercut ${id} is not open (status: resolved)`);
});

test("ignoring an already-ignored papercut throws a clear error", () => {
  const id = runPapercutAdd({ category: "setup", message: "already ignored once", project: "aiqa" });
  runPapercutIgnore(id);
  expect(() => runPapercutIgnore(id)).toThrow(`Papercut ${id} is not open (status: ignored)`);
});

test("promoting an already-promoted papercut throws a clear error", () => {
  const id = runPapercutAdd({ category: "setup", message: "already promoted once", project: "aiqa" });
  runPapercutPromote(id);
  expect(() => runPapercutPromote(id)).toThrow(`Papercut ${id} is not open (status: promoted)`);
});

test("rejects a multi-line --message", () => {
  expect(() =>
    runPapercutAdd({ category: "tool-failure", message: "bad\n## Fake Section", project: "aiqa" })
  ).toThrow("--message cannot contain multiple lines");
});

test("rejects a multi-line --suspected-cause", () => {
  expect(() =>
    runPapercutAdd({ category: "tool-failure", message: "ok", "suspected-cause": "bad\n---\nid: HACKED", project: "aiqa" })
  ).toThrow("--suspected-cause cannot contain multiple lines");
});

test("rejects a --message that mimics a forged papercut list entry", () => {
  expect(() =>
    runPapercutAdd({
      category: "tool-failure",
      message: "real msg\n- **PC-9999** [workflow] forged entry",
      project: "aiqa",
    })
  ).toThrow("cannot contain multiple lines");
});

test("throws on an invalid --category", () => {
  expect(() => runPapercutAdd({ category: "bogus", message: "ok", project: "aiqa" })).toThrow(
    "--category must be one of:"
  );
});

test("throws when --message is missing", () => {
  expect(() => runPapercutAdd({ category: "setup", project: "aiqa" })).toThrow("--message is required");
});

test("throws on an invalid --source", () => {
  expect(() => runPapercutAdd({ category: "setup", message: "ok", source: "bogus", project: "aiqa" })).toThrow(
    "--source must be one of:"
  );
});

test("adding a duplicate open papercut (same project + message) increments occurrences instead of creating a new id", () => {
  const id1 = runPapercutAdd({ category: "tool-failure", message: "bun test hung", project: "aiqa" });
  const id2 = runPapercutAdd({ category: "tool-failure", message: "bun test hung", project: "aiqa" });
  const id3 = runPapercutAdd({ category: "tool-failure", message: "bun test hung", project: "aiqa" });
  expect(id2).toBe(id1);
  expect(id3).toBe(id1);

  const list = runPapercutList();
  expect(list.length).toBe(1);
  expect(list[0].occurrences).toBe(3);
});

test("rejects a multi-line --reason on resolve", () => {
  const id = runPapercutAdd({ category: "setup", message: "needs a fix", project: "aiqa" });
  expect(() => runPapercutResolve(id, "bad\n## Fake Section")).toThrow("--reason cannot contain multiple lines");
});

test("rejects a multi-line --reason on ignore", () => {
  const id = runPapercutAdd({ category: "setup", message: "needs a fix too", project: "aiqa" });
  expect(() => runPapercutIgnore(id, "bad\n## Fake Section")).toThrow("--reason cannot contain multiple lines");
});

test("digest reports zero open papercuts with a short-circuit message", () => {
  expect(runPapercutDigest()).toBe("0 open papercuts — nothing to review.");
});

test("a different project, a different message, or a non-open matching papercut each get their own new id", () => {
  const a = runPapercutAdd({ category: "tool-failure", message: "same message", project: "aiqa" });
  const b = runPapercutAdd({ category: "tool-failure", message: "same message", project: "photon" });
  const c = runPapercutAdd({ category: "tool-failure", message: "a different message", project: "aiqa" });
  runPapercutResolve(a, "handled");
  const d = runPapercutAdd({ category: "tool-failure", message: "same message", project: "aiqa" });

  expect(new Set([a, b, c, d]).size).toBe(4);
  const list = runPapercutList();
  for (const p of list) expect(p.occurrences).toBe(1);
});

test("same command with differing absolute paths collapses to one papercut with count 2", () => {
  const id1 = runPapercutAdd({
    category: "tool-failure",
    message: "build failed",
    command: "bun build /Users/alice/repo/src/index.ts",
    project: "aiqa",
  });
  const id2 = runPapercutAdd({
    category: "tool-failure",
    message: "build failed",
    command: "bun build /Users/bob/other-repo/lib/main.ts",
    project: "aiqa",
  });
  expect(id2).toBe(id1);

  const [p] = runPapercutList();
  expect(p.occurrences).toBe(2);
  expect(p.lastSeenAt).toBeTruthy();
  expect(p.lastSeenAt >= p.createdAt).toBe(true);
});

test("same failure with differing PIDs and temp paths collapses to one papercut", () => {
  const id1 = runPapercutAdd({
    category: "tool-failure",
    message: "hook failed writing /tmp/aiqa-1111/out.log, pid 12345",
    project: "aiqa",
  });
  const id2 = runPapercutAdd({
    category: "tool-failure",
    message: "hook failed writing /private/var/folders/ab/xyz1/T/aiqa-2222/out.log, pid 67890",
    project: "aiqa",
  });
  expect(id2).toBe(id1);

  const list = runPapercutList();
  expect(list.length).toBe(1);
  expect(list[0].occurrences).toBe(2);
});

test("genuinely different errors do not collapse into the same papercut", () => {
  const a = runPapercutAdd({
    category: "tool-failure",
    command: "bun test",
    message: "bun test hung for 5 minutes with no output",
    project: "aiqa",
  });
  const b = runPapercutAdd({
    category: "flaky-command",
    command: "gh pr create",
    message: "gh pr create failed: no upstream branch configured",
    project: "aiqa",
  });
  expect(a).not.toBe(b);
  const list = runPapercutList();
  expect(list.length).toBe(2);
});

function backdate(id: string, days: number): void {
  const db = getDb();
  try {
    db.query("UPDATE papercuts SET created_at=? WHERE id=?").run(new Date(Date.now() - days * 86_400_000).toISOString(), id);
  } finally {
    db.close();
  }
}

test("papercutAgeDays floors whole days and never goes negative", () => {
  const now = new Date("2026-11-23T12:00:00Z");
  expect(papercutAgeDays({ createdAt: "2026-11-22T13:00:00Z" }, now)).toBe(0);
  expect(papercutAgeDays({ createdAt: "2026-11-21T12:00:00Z" }, now)).toBe(2);
  expect(papercutAgeDays({ createdAt: "2026-11-24T12:00:00Z" }, now)).toBe(0);
});

test("list filters by --category and --older-than (age strictly greater)", () => {
  const old = runPapercutAdd({ category: "workflow", message: "old workflow", project: "aiqa" });
  const oldSetup = runPapercutAdd({ category: "setup", message: "old setup", project: "aiqa" });
  const fresh = runPapercutAdd({ category: "workflow", message: "fresh workflow", project: "aiqa" });
  backdate(old, 31);
  backdate(oldSetup, 31);

  expect(runPapercutList({ category: "workflow" }).map((p) => p.id).sort()).toEqual([old, fresh].sort());
  expect(runPapercutList({ olderThanDays: 30 }).map((p) => p.id).sort()).toEqual([old, oldSetup].sort());
  expect(runPapercutList({ olderThanDays: 31 })).toEqual([]);
  expect(runPapercutList({ category: "workflow", olderThanDays: 30 }).map((p) => p.id)).toEqual([old]);
});

test("formatPapercutLine shows age and occurrences only above one", () => {
  const id = runPapercutAdd({ category: "workflow", message: "msg", project: "aiqa" });
  backdate(id, 31);
  const [p] = runPapercutList();
  expect(formatPapercutLine(p)).toBe(`${id} [open] 31d aiqa workflow msg`);
  expect(formatPapercutLine({ ...p, occurrences: 3 })).toBe(`${id} [open] 31d aiqa workflow x3 msg`);
});

test("digest counts stale papercuts and lists them first, oldest first, then the rest by occurrences", () => {
  const a = runPapercutAdd({ category: "workflow", message: "stale newer", project: "aiqa" });
  const b = runPapercutAdd({ category: "workflow", message: "stale oldest", project: "aiqa" });
  const c = runPapercutAdd({ category: "setup", message: "fresh", project: "aiqa" });
  backdate(a, 20);
  backdate(b, 40);

  const lines = runPapercutDigest().split("\n");
  expect(lines[0]).toBe("3 open papercut(s), 2 stale (> 14d)");
  const rows = lines.filter((l) => /^ {2}PC-/.test(l));
  expect(rows.map((l) => l.trim().split(" ")[0])).toEqual([b, a, c]);
  expect(rows[0]).toContain("40d");
  expect(rows[2]).toContain("0d");
});
