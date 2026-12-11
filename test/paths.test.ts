import { test, expect, afterEach } from "bun:test";
import { workspaceRoot, tasksDir, regressionsDir } from "../src/core/paths";
import os from "node:os";
import path from "node:path";

const ORIGINAL_HOME = process.env.AIQA_HOME;

afterEach(() => {
  if (ORIGINAL_HOME === undefined) delete process.env.AIQA_HOME;
  else process.env.AIQA_HOME = ORIGINAL_HOME;
});

test("defaults to ~/.aiqa when AIQA_HOME unset", () => {
  delete process.env.AIQA_HOME;
  expect(workspaceRoot()).toBe(path.join(os.homedir(), ".aiqa"));
});

test("uses AIQA_HOME when set", () => {
  process.env.AIQA_HOME = "/tmp/aiqa-test-home";
  expect(workspaceRoot()).toBe("/tmp/aiqa-test-home");
  expect(tasksDir()).toBe("/tmp/aiqa-test-home/tasks");
  expect(regressionsDir()).toBe("/tmp/aiqa-test-home/regressions");
});
