import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { serializeFrontmatter } from "../../src/core/frontmatter";
import { migrateFromMarkdown, loadTask, listRegressions, exportAllProjections } from "../../src/core/store";

let tmpHome: string;
beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-migrate-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
});
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

function legacyTask(id: string, extraBody = "") {
  const data = { id, type: "bug", project: "photon", status: "ready_for_final_review", risk: "high",
    priority: "100", repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "true", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z" };
  const body = `# ${id} title\n\n## Acceptance Criteria\n- [x] done\n\n## Test Result\nDate: t\nResult: pass\nEvidence: ok\n${extraBody}`;
  fs.writeFileSync(path.join(tmpHome, "tasks", `${id}.md`), serializeFrontmatter(data, body));
}

test("migrate imports tasks preserving id, fields, and the verbatim body", () => {
  legacyTask("QA-0007", "\n## Comments\n- 2026: a note\n");
  const counts = migrateFromMarkdown({});
  expect(counts.tasks).toBe(1);
  const { data, body } = loadTask("QA-0007");
  expect(data.status).toBe("ready_for_final_review");
  expect(data.regression_required).toBe("true");
  expect(data.created_at).toBe("2026-01-01T00:00:00.000Z");
  expect(body).toContain("Result: pass");
  expect(body).toContain("- 2026: a note");
});

test("migrate imports regressions linked to their task", () => {
  legacyTask("QA-0001");
  fs.writeFileSync(path.join(tmpHome, "regressions", "REG-0001.md"),
    serializeFrontmatter({ id: "REG-0001", task_id: "QA-0001", mode: "manual", command: "", expected: "", created_at: "t" }, "# Reg title\n"));
  const counts = migrateFromMarkdown({});
  expect(counts.regressions).toBe(1);
  expect(listRegressions()).toEqual([{ id: "REG-0001", taskId: "QA-0001", title: "Reg title" }]);
});

test("migrate refuses to run twice without --force and succeeds with it", () => {
  legacyTask("QA-0001");
  migrateFromMarkdown({});
  expect(() => migrateFromMarkdown({})).toThrow(/already contains/);
  expect(migrateFromMarkdown({ force: true }).tasks).toBe(1);
});

import { runDoctor, migrateFromMarkdown as _m } from "../../src/core/store";
import { runNew } from "../../src/commands/new";
import { taskFilePath } from "../../src/core/task";

test("doctor reports clean on a freshly written task", () => {
  runNew("bug", { project: "p", title: "t", description: "d" });
  expect(runDoctor().ok).toBe(true);
});

test("doctor detects projection drift", () => {
  const id = runNew("bug", { project: "p", title: "t", description: "d" });
  fs.writeFileSync(taskFilePath(id), "tampered\n");
  const res = runDoctor();
  expect(res.ok).toBe(false);
  expect(res.problems.join("\n")).toContain(id);
});

import { runPapercutAdd } from "../../src/commands/papercut";
import { papercutsProjectionPath } from "../../src/core/paths";

test("doctor detects papercuts projection drift", () => {
  runPapercutAdd({ category: "tool-failure", message: "bun test hung for 5 minutes", project: "aiqa" });
  fs.writeFileSync(papercutsProjectionPath(), "tampered\n");
  const res = runDoctor();
  expect(res.ok).toBe(false);
  expect(res.problems.join("\n")).toContain("papercuts");
});

test("doctor detects a missing papercuts projection file", () => {
  runPapercutAdd({ category: "tool-failure", message: "some other papercut", project: "aiqa" });
  fs.rmSync(papercutsProjectionPath(), { force: true });
  const res = runDoctor();
  expect(res.ok).toBe(false);
  expect(res.problems.join("\n")).toContain("missing papercuts projection");
});

test("exportAllProjections reports the correct papercut count", () => {
  runPapercutAdd({ category: "tool-failure", message: "papercut one", project: "aiqa" });
  runPapercutAdd({ category: "tool-failure", message: "papercut two", project: "aiqa" });
  runPapercutAdd({ category: "tool-failure", message: "papercut three", project: "other" });
  const counts = exportAllProjections();
  expect(counts.papercuts).toBe(3);
});
