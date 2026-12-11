import { test, expect } from "bun:test";
import { computePapercutFingerprint, normalizeForFingerprint } from "../../src/core/papercut-fingerprint";

test("identical text collapses to the same fingerprint", () => {
  const a = computePapercutFingerprint({ command: "bun test", message: "bun test hung for 5 minutes" });
  const b = computePapercutFingerprint({ command: "bun test", message: "bun test hung for 5 minutes" });
  expect(a).toBe(b);
});

test("differing /Users absolute paths collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({
    message: "ENOENT: no such file or directory, open '/Users/alice/repo/src/index.ts'",
  });
  const b = computePapercutFingerprint({
    message: "ENOENT: no such file or directory, open '/Users/bob/other-repo/lib/main.ts'",
  });
  expect(a).toBe(b);
});

test("differing temp paths and pids collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({
    message: "hook failed writing /private/var/folders/ab/xyz1/T/aiqa-1234/out.log, pid 12345",
  });
  const b = computePapercutFingerprint({
    message: "hook failed writing /tmp/aiqa-9999/out.log, pid 67890",
  });
  expect(a).toBe(b);
});

test("differing ISO timestamps collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({ message: "task claimed_until 2026-08-05T12:30:00.123Z expired" });
  const b = computePapercutFingerprint({ message: "task claimed_until 2026-09-11T03:05:59Z expired" });
  expect(a).toBe(b);
});

test("differing line:col numbers collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({ message: "src/core/store.ts:2340:17 - type error" });
  const b = computePapercutFingerprint({ message: "src/core/store.ts:88:4 - type error" });
  expect(a).toBe(b);
});

test("differing hex hashes collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({ message: "checkout failed at commit a1b2c3d4e5f6 unexpectedly" });
  const b = computePapercutFingerprint({ message: "checkout failed at commit 0011223344556677889900aabbccddeeff0011 unexpectedly" });
  expect(a).toBe(b);
});

test("differing ports collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({ message: "could not connect to localhost:5173" });
  const b = computePapercutFingerprint({ message: "could not connect to localhost:41022" });
  expect(a).toBe(b);
});

test("differing QA/PC task ids collapse to the same fingerprint", () => {
  const a = computePapercutFingerprint({ message: "claiming QA-1023 failed: lock held" });
  const b = computePapercutFingerprint({ message: "claiming PC-0456 failed: lock held" });
  expect(a).toBe(b);
});

test("a genuinely different command/message produces a different fingerprint", () => {
  const a = computePapercutFingerprint({
    command: "bun test",
    message: "bun test hung for 5 minutes with no output",
  });
  const b = computePapercutFingerprint({
    command: "gh pr create",
    message: "gh pr create failed: no upstream branch configured",
  });
  expect(a).not.toBe(b);
});

test("normalizeForFingerprint replaces placeholders in the documented order without cross-matching", () => {
  const normalized = normalizeForFingerprint(
    "/Users/alice/tmp/run.log line 12 col 4 pid: 4242 at 2026-08-05T12:30:00Z port :5173"
  );
  expect(normalized).toContain("<PATH>");
  expect(normalized).toContain("line <N>");
  expect(normalized).toContain("column <N>");
  expect(normalized).toContain("pid <PID>");
  expect(normalized).toContain("<TS>");
  expect(normalized).toContain("<PORT>");
});
