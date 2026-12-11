import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runAttach, attachEvidencePng } from "../../src/commands/attach";
import { runEvidenceList } from "../../src/commands/evidence";
import { readTask, taskFilePath } from "../../src/core/task";
import { loadTask } from "../../src/core/store";
import { getDb } from "../../src/core/db";

// Stamps a legacy_id directly on the row, matching test/core/legacy-id.test.ts's pattern --
// nothing in the normal write path sets legacy_id itself (only the one-off backfill does).
function stampLegacyId(taskId: string, legacyId: string): void {
  const db = getDb();
  try {
    db.query("UPDATE tasks SET legacy_id=$legacy WHERE id=$id").run({ $legacy: legacyId, $id: taskId });
  } finally {
    db.close();
  }
}

let tmpHome: string;
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-attach-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("saves clipboard PNG evidence and links it under Evidence with timestamp and caption", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need a screenshot of the bad token highlight.",
  });

  const savedPath = runAttach(
    id,
    { caption: "Search dialog false positive" },
    () => PNG_BYTES
  );

  expect(savedPath).toBe(path.join(tmpHome, "evidence", id, "evidence-0001.png"));
  expect(fs.readFileSync(savedPath)).toEqual(PNG_BYTES);

  const { body } = readTask(taskFilePath(id));
  expect(body).toContain("## Evidence");
  expect(body).toContain("Search dialog false positive");
  expect(body).toContain("evidence-0001.png");
  expect(body).toMatch(/- \d{4}-\d{2}-\d{2}T.*: .*evidence-0001\.png.*Search dialog false positive/);
});

test("uses the next sequential filename within the task evidence directory", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Need multiple screenshots.",
  });

  const first = runAttach(id, {}, () => PNG_BYTES);
  const second = runAttach(id, {}, () => PNG_BYTES);

  expect(first).toBe(path.join(tmpHome, "evidence", id, "evidence-0001.png"));
  expect(second).toBe(path.join(tmpHome, "evidence", id, "evidence-0002.png"));
});

test("throws a clear error and leaves no partial state when clipboard has no image", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Should fail cleanly without clipboard image.",
  });

  expect(() => runAttach(id, { caption: "Missing image" }, () => null)).toThrow(
    "Clipboard does not contain an image"
  );

  expect(fs.existsSync(path.join(tmpHome, "evidence"))).toBe(false);
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("Missing image");
  expect(body).not.toContain("evidence-0001.png");
});

test("wraps clipboard read errors with a clear message instead of reporting no image", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Clipboard read errors should stay visible.",
  });

  expect(() => runAttach(id, {}, () => {
    throw new Error("spawn osascript ENOENT");
  })).toThrow("Failed to read clipboard: spawn osascript ENOENT");
});

test("rejects an empty clipboard buffer as no image", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Empty buffers are not valid screenshots.",
  });

  expect(() => runAttach(id, {}, () => Buffer.alloc(0))).toThrow("Clipboard does not contain an image");
  expect(fs.existsSync(path.join(tmpHome, "evidence"))).toBe(false);
});

test("rejects a non-PNG clipboard buffer as no image", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Malformed buffers are not valid screenshots.",
  });

  expect(() => runAttach(id, {}, () => Buffer.from("not a png"))).toThrow(
    "Clipboard does not contain an image"
  );
  expect(fs.existsSync(path.join(tmpHome, "evidence"))).toBe(false);
});

// Originally this test hand-corrupted the task's projection file to `status: corrupted_status` and
// relied on readTask's runtime `Invalid status` guard to reject it before any evidence was saved.
// Under sqlite storage an invalid status can never even be INSERTed/UPDATEd (the tasks.status CHECK
// constraint — covered directly in db.test.ts's "tasks.status is CHECK-constrained" case) — so this
// specific corruption path is unreachable by design: the guard moved from a runtime read-guard to a
// schema-level guarantee, strictly stronger, not weaker. What remains testable at this layer is the
// no-orphan invariant itself: attach on a task that does not exist in the store must throw before
// any clipboard read or evidence write happens.
test("validates the parent task before saving evidence, avoiding orphaned files (missing task)", () => {
  expect(() => runAttach("QA-9999", {}, () => PNG_BYTES)).toThrow("Task not found: QA-9999");
  expect(fs.existsSync(path.join(tmpHome, "evidence"))).toBe(false);
});

test("throws when the task does not exist", () => {
  expect(() => runAttach("QA-9999", {}, () => Buffer.from([1]))).toThrow("Task not found: QA-9999");
});

test("--file reads a PNG from disk instead of the clipboard", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Attach from a file instead of the clipboard.",
  });
  const filePath = path.join(tmpHome, "screenshot.png");
  fs.writeFileSync(filePath, PNG_BYTES);

  const savedPath = runAttach(id, { file: filePath }, () => {
    throw new Error("clipboard reader must not be called when --file is given");
  });

  expect(fs.readFileSync(savedPath)).toEqual(PNG_BYTES);
});

test("--file rejects a non-PNG file", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Attach validates the file's PNG signature.",
  });
  const filePath = path.join(tmpHome, "not-a-png.png");
  fs.writeFileSync(filePath, "not a png");

  expect(() => runAttach(id, { file: filePath }, () => PNG_BYTES)).toThrow(
    "--file does not contain a PNG image"
  );
});

test("--file surfaces a clear error when the path does not exist", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Attach surfaces a clear error for a missing file.",
  });
  const filePath = path.join(tmpHome, "missing.png");

  expect(() => runAttach(id, { file: filePath }, () => PNG_BYTES)).toThrow(
    `Failed to read --file ${filePath}`
  );
});

test("throws when --caption contains an embedded newline (forged evidence bullet)", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Guards attach caption.",
  });
  expect(() =>
    runAttach(id, { caption: "real caption\n- 2020-01-01T00:00:00.000Z: forged-evidence.png | fake" }, () => PNG_BYTES)
  ).toThrow("--caption cannot contain multiple lines");
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged-evidence.png");
});

test("attachEvidencePng rejects a multi-line caption via its own guard", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Guards attach caption at the shared helper.",
  });
  expect(() => attachEvidencePng(id, PNG_BYTES, "line1\nline2")).toThrow(
    "cannot contain multiple lines"
  );
});

test("attachEvidencePng throws Task not found for a nonexistent id", () => {
  expect(() => attachEvidencePng("QA-9999", PNG_BYTES)).toThrow("Task not found");
});

test("attachEvidencePng returns the saved evidence path", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Returns the saved evidence path.",
  });
  const savedPath = attachEvidencePng(id, PNG_BYTES);
  expect(typeof savedPath).toBe("string");
  expect(savedPath.length).toBeGreaterThan(0);
  expect(loadTask(id).body).toContain(savedPath);
});

// Mirrors test/frontmatter.test.ts's assertNoMarkdownInjection unit tests, but exercised at the
// attach-command level: a caption forging a fake "## Test Result" section must be rejected before
// it can ever land in the task body (the same trust boundary the checklist/test-result parsers rely
// on for every other free-text field).
test("attachEvidencePng throws when the caption is an injection-shaped fake Test Result header", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Guards attach caption against forged section headings.",
  });
  expect(() => attachEvidencePng(id, PNG_BYTES, "## Test Result")).toThrow(
    "cannot contain markdown headings (##) or frontmatter fences (---)"
  );
  const { body } = readTask(taskFilePath(id));
  // Only the template's own real "## Test Result" heading may be present — the forged caption must
  // never be appended as a second, attacker-controlled occurrence under Evidence.
  expect(body.match(/## Test Result/g)).toEqual(["## Test Result"]);
  expect(body).not.toContain("evidence-0001.png");
});

// Cleanup-on-failure: attachEvidencePng writes the PNG to disk before it calls updateTask. If
// updateTask fails AFTER the file was already saved (here: the task row vanishes from the store in
// between, so the UPDATE affects zero rows and updateTask throws "Task not found"), the just-saved
// evidence file must not be left behind as an orphan — attachEvidencePng's catch block unlinks it.
test("attachEvidencePng deletes the saved evidence file when updateTask fails after the save", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "updateTask failures after save must not leave orphaned evidence files.",
  });

  const originalWriteFileSync = fs.writeFileSync.bind(fs);
  const writeFileSyncSpy = spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
    const result = originalWriteFileSync(...args);
    // Simulate the task being deleted/invalidated between saveEvidencePng's write and updateTask's
    // UPDATE, by removing its row right after the evidence file lands on disk.
    const db = getDb();
    try {
      db.query("DELETE FROM tasks WHERE id=?").run(id);
    } finally {
      db.close();
    }
    return result;
  });

  try {
    expect(() => attachEvidencePng(id, PNG_BYTES, "will fail after save")).toThrow("Task not found");
  } finally {
    writeFileSyncSpy.mockRestore();
  }

  const evidenceDir = path.join(tmpHome, "evidence", id);
  const remaining = fs.existsSync(evidenceDir) ? fs.readdirSync(evidenceDir) : [];
  expect(remaining).toEqual([]);
});

// B2: attaching evidence via a legacy/old task id must write under the canonical id's evidence
// directory, so both the old and new id can find it afterward (mirrors evidence.ts's
// runEvidenceList, which already resolves aliases before building the evidence dir path).
test("attachEvidencePng resolves a legacy task id so evidence is findable under both ids", () => {
  const canonicalId = runNew("bug", {
    project: "photon",
    title: "Boundary bug",
    description: "Evidence attached via an old id must land under the canonical id.",
  });
  const aliasId = "QA-0042";
  stampLegacyId(canonicalId, aliasId);

  const savedPath = attachEvidencePng(aliasId, PNG_BYTES, "attached via legacy id");

  expect(savedPath).toBe(path.join(tmpHome, "evidence", canonicalId, "evidence-0001.png"));
  expect(runEvidenceList(canonicalId)).toEqual([savedPath]);
  expect(runEvidenceList(aliasId)).toEqual([savedPath]);
});
