import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runPass } from "../../src/commands/pass";
import { runRegressionAdd, runRegressionList } from "../../src/commands/regression";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-regression-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  fs.mkdirSync(path.join(tmpHome, "regressions"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("creates a regression file and links it under the task's Regression section", () => {
  const taskId = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Regression file should link back to task.",
    "regression-required": true,
  });
  runMove(taskId, "ready_for_manual_test");
  runPass(taskId, "passed");
  const regId = runRegressionAdd(taskId, {
    manual: true,
    title: "Boundary matching with earlier false positive",
    expected: "PROD-1 matches only exact token",
  });
  expect(regId).toBe("REG-0001");
  const regRaw = fs.readFileSync(path.join(tmpHome, "regressions", `${regId}.md`), "utf-8");
  expect(regRaw).toContain("task_id: " + taskId);
  expect(regRaw).toContain("mode: manual");
  const { data, body } = readTask(taskFilePath(taskId));
  expect(body).toContain(regId);
  expect(data.status).toBe("ready_for_final_review");
});

test("creates a command-mode regression without transitioning status if task isn't needs_regression", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Command regression path." });
  const regId = runRegressionAdd(taskId, { command: "bun test tests/foo.test.ts", title: "Foo regression" });
  const regRaw = fs.readFileSync(path.join(tmpHome, "regressions", `${regId}.md`), "utf-8");
  expect(regRaw).toContain("mode: command");
  expect(regRaw).toContain("command: bun test tests/foo.test.ts");
  const { data, body } = readTask(taskFilePath(taskId));
  expect(data.status).toBe("backlog");
  expect(body).toContain(regId);
});

test("lists all regressions", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Regression list should show all." });
  runRegressionAdd(taskId, { manual: true, title: "Case A" });
  runRegressionAdd(taskId, { manual: true, title: "Case B" });
  const list = runRegressionList();
  expect(list.length).toBe(2);
  expect(list[0].title).toBe("Case A");
});

test("throws when neither --manual nor --command is given", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Regression mode is required." });
  expect(() => runRegressionAdd(taskId, { title: "No mode" })).toThrow(
    "Either --manual or --command is required"
  );
});

test("throws when --command is given as a bare flag with no value", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Bare --command flag is required." });
  expect(() => runRegressionAdd(taskId, { command: true, title: "Bare command flag" })).toThrow(
    "--command requires a non-empty value"
  );
});

test("throws when both --manual and --command are given", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Manual and command are exclusive." });
  expect(() =>
    runRegressionAdd(taskId, { manual: true, command: "bun test tests/foo.test.ts", title: "Both modes" })
  ).toThrow("--manual and --command are mutually exclusive");
});

test("throws when --command is an empty string", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Empty --command is required." });
  expect(() => runRegressionAdd(taskId, { command: "", title: "Empty command" })).toThrow(
    "Either --manual or --command is required"
  );
});

// The original version of this test appended raw text to the regression's .md projection file and
// asserted runRegressionList() ignored it — proving the frontmatter *parser* was robust against
// body text that merely looks like frontmatter. runRegressionList now reads the DB (the title/
// task_id columns are set once, at insert, from the real title/task id), so a post-hoc edit to the
// projection file has no bearing on it; that specific parser-robustness case moved to
// frontmatter.test.ts / store level. This replacement instead proves list returns each
// regression's real title and task link straight from the store.
test("list returns each regression's real title and task link from the store", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Regression list should show all." });
  const regA = runRegressionAdd(taskId, { manual: true, title: "Case A" });
  const regB = runRegressionAdd(taskId, { manual: true, title: "Case B" });
  const list = runRegressionList();
  expect(list).toEqual([
    { id: regA, taskId, title: "Case A" },
    { id: regB, taskId, title: "Case B" },
  ]);
});

test("throws when --title contains an embedded newline", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Guards regression title." });
  expect(() => runRegressionAdd(taskId, { manual: true, title: "Evil\n## Fake Section" })).toThrow(
    "--title cannot contain multiple lines"
  );
});

test("throws when --command contains an embedded newline", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Guards regression command." });
  expect(() =>
    runRegressionAdd(taskId, { command: "bun test\nid: HACKED", title: "Bad command" })
  ).toThrow("--command cannot contain multiple lines");
});

test("throws when --expected contains an embedded newline", () => {
  const taskId = runNew("bug", { project: "photon", title: "Bug", description: "Guards regression expected." });
  expect(() =>
    runRegressionAdd(taskId, { manual: true, title: "Bad expected", expected: "ok\nid: HACKED" })
  ).toThrow("--expected cannot contain multiple lines");
});
