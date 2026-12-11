import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { listEvidence } from "../../src/core/evidence";
import { evidenceTaskDir } from "../../src/core/paths";

let tmpHome: string;
beforeEach(() => { tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-ev-")); process.env.AIQA_HOME = tmpHome; });
afterEach(() => { delete process.env.AIQA_HOME; fs.rmSync(tmpHome, { recursive: true, force: true }); });

test("listEvidence returns [] when the task has no evidence dir", () => {
  expect(listEvidence("QA-0001")).toEqual([]);
});

test("listEvidence returns sorted png filenames", () => {
  const dir = evidenceTaskDir("QA-0001");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "evidence-2.png"), "x");
  fs.writeFileSync(path.join(dir, "evidence-1.png"), "x");
  fs.writeFileSync(path.join(dir, "notes.txt"), "x");
  expect(listEvidence("QA-0001")).toEqual(["evidence-1.png", "evidence-2.png"]);
});
