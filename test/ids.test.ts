import { test, expect, beforeEach, afterEach } from "bun:test";
import { nextId, reserveNextPath } from "../src/core/ids";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-ids-"));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("returns QA-0001 and creates the directory for an empty/missing directory", () => {
  const emptyDir = path.join(tmpDir, "does-not-exist-yet");
  expect(nextId(emptyDir, "QA", () => "content")).toBe("QA-0001");
  expect(fs.existsSync(emptyDir)).toBe(true);
});

test("writes the exact content returned by buildContent, keyed by the final id", () => {
  const id = nextId(tmpDir, "QA", (candidateId) => `id: ${candidateId}\nstatus: backlog\n`);
  expect(fs.readFileSync(path.join(tmpDir, `${id}.md`), "utf-8")).toBe(`id: ${id}\nstatus: backlog\n`);
});

test("never creates a partial/empty file even transiently", () => {
  let callCount = 0;
  const id = nextId(tmpDir, "QA", () => {
    callCount++;
    return "full-content";
  });
  expect(callCount).toBe(1);
  expect(fs.readFileSync(path.join(tmpDir, `${id}.md`), "utf-8")).toBe("full-content");
});

test("retries with the next id when the candidate file appears between the scan and the exclusive write (EEXIST)", () => {
  let calls = 0;
  const id = nextId(tmpDir, "QA", (candidateId) => {
    calls++;
    if (calls === 1) {
      // Simulate another process winning the race for this exact candidate id
      // right after nextId's own scan but before this call's `wx` write lands.
      fs.writeFileSync(path.join(tmpDir, `${candidateId}.md`), "raced", { flag: "wx" });
    }
    return "real-content";
  });
  expect(id).toBe("QA-0002");
  expect(fs.readFileSync(path.join(tmpDir, "QA-0001.md"), "utf-8")).toBe("raced");
  expect(fs.readFileSync(path.join(tmpDir, "QA-0002.md"), "utf-8")).toBe("real-content");
});

test("returns next sequential id based on existing files", () => {
  fs.writeFileSync(path.join(tmpDir, "QA-0001.md"), "");
  fs.writeFileSync(path.join(tmpDir, "QA-0003.md"), "");
  expect(nextId(tmpDir, "QA", () => "content")).toBe("QA-0004");
});

test("ignores files with a different prefix", () => {
  fs.writeFileSync(path.join(tmpDir, "REG-0009.md"), "");
  expect(nextId(tmpDir, "QA", () => "content")).toBe("QA-0001");
});

test("never returns the same id twice even if called back to back", () => {
  const first = nextId(tmpDir, "QA", () => "content");
  const second = nextId(tmpDir, "QA", () => "content");
  expect(first).not.toBe(second);
});

test("reserveNextPath reuses the same exclusive-create retry loop for non-markdown assets", () => {
  const reserved = reserveNextPath(tmpDir, "evidence", ".png", () => Buffer.from("png-data"));
  expect(reserved.id).toBe("evidence-0001");
  expect(reserved.filePath).toBe(path.join(tmpDir, "evidence-0001.png"));
  expect(fs.readFileSync(reserved.filePath)).toEqual(Buffer.from("png-data"));
});
