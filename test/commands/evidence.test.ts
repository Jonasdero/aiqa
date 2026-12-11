import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runAttach } from "../../src/commands/attach";
import { runEvidenceList } from "../../src/commands/evidence";

let tmpHome: string;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-evidence-cmd-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("lists no evidence for a task with none attached", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "No evidence attached yet.",
  });

  expect(runEvidenceList(id)).toEqual([]);
});

test("lists saved evidence file paths in order after attaching", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need to browse saved screenshots without aiqa show.",
  });

  const first = runAttach(id, {}, () => PNG_BYTES);
  const second = runAttach(id, {}, () => PNG_BYTES);

  const listed = runEvidenceList(id);
  expect(listed).toEqual([first, second]);
  expect(listed).toEqual([
    path.join(tmpHome, "evidence", id, "evidence-0001.png"),
    path.join(tmpHome, "evidence", id, "evidence-0002.png"),
  ]);
});

test("throws when the task does not exist", () => {
  expect(() => runEvidenceList("QA-9999")).toThrow("Task not found: QA-9999");
});
