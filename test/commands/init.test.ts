import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runInit } from "../../src/commands/init";
import { tasksDir, regressionsDir, dbPath } from "../../src/core/paths";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-init-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("creates tasks and regressions directories", () => {
  runInit();
  expect(fs.existsSync(tasksDir())).toBe(true);
  expect(fs.existsSync(regressionsDir())).toBe(true);
});

test("is idempotent when run twice", () => {
  runInit();
  expect(() => runInit()).not.toThrow();
});

test("init creates the sqlite database", () => {
  runInit();
  expect(fs.existsSync(dbPath())).toBe(true);
});
