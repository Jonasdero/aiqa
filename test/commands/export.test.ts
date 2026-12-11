import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { exportAllProjections } from "../../src/core/store";
import { taskFilePath } from "../../src/core/task";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-export-")); process.env.AIQA_HOME = tmpHome; fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true }); });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("exportAllProjections rewrites a deleted projection file from the database", () => {
  const id = runNew("bug", { project: "p", title: "t", description: "d" });
  fs.rmSync(taskFilePath(id));
  expect(fs.existsSync(taskFilePath(id))).toBe(false);
  const counts = exportAllProjections();
  expect(counts.tasks).toBe(1);
  expect(fs.existsSync(taskFilePath(id))).toBe(true);
  expect(fs.readFileSync(taskFilePath(id), "utf-8")).toContain(`id: ${id}`);
});
