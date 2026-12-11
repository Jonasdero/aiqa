import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { readConfig, writeConfig } from "../src/core/config";
import { configPath } from "../src/core/paths";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-config-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("readConfig defaults to git disabled when no file exists", () => {
  expect(readConfig()).toEqual({ git: { enabled: false, auto_commit: false } });
});

test("writeConfig round-trips through YAML", () => {
  writeConfig({ git: { enabled: true, auto_commit: true } });
  expect(fs.existsSync(configPath())).toBe(true);
  expect(readConfig()).toEqual({ git: { enabled: true, auto_commit: true } });
});
