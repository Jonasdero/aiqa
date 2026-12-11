import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { upsertProjectProfile } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-project-prefix-store-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("upsertProjectProfile rejects a malformed prefix directly, with no CLI-layer check involved", () => {
  expect(() => upsertProjectProfile("p", { prefix: "tail" })).toThrow(/2-8 uppercase letters/);
});

test("upsertProjectProfile rejects a reserved prefix directly", () => {
  expect(() => upsertProjectProfile("p", { prefix: "QA" })).toThrow(/reserved/);
});

test("upsertProjectProfile rejects a prefix already used by a different project", () => {
  upsertProjectProfile("a", { prefix: "TAIL" });
  expect(() => upsertProjectProfile("b", { prefix: "TAIL" })).toThrow(/already used by project "a"/);
});

test("upsertProjectProfile allows re-setting a project's own prefix to the same value", () => {
  upsertProjectProfile("a", { prefix: "TAIL" });
  expect(() => upsertProjectProfile("a", { prefix: "TAIL" })).not.toThrow();
});
