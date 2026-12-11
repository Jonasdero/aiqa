import { test, expect } from "bun:test";
import {
  extractSection,
  parseChecklist,
  latestTestResult,
  parseBulletLines,
  replaceSection,
} from "../../src/core/sections";

test("extractSection returns null when the heading is absent", () => {
  expect(extractSection("# Title\n\n## Context\nsome context\n", "## Nonexistent")).toBeNull();
});

test("extractSection correctly extracts a section whose heading is the very last line of the body", () => {
  const body = "# Title\n\n## Context\nsome context\n\n## Evidence";
  const section = extractSection(body, "## Evidence");
  expect(section).toEqual(["## Evidence"]);
});

test("parseChecklist treats an uppercase \"[X]\" as checked (case-insensitive)", () => {
  const items = parseChecklist(["- [X] done thing"]);
  expect(items).toEqual([{ checked: true, text: "done thing" }]);
});

test("parseChecklist excludes a checkbox line with no text after it", () => {
  const items = parseChecklist(["- [ ]", "- [ ] real item"]);
  expect(items).toEqual([{ checked: false, text: "real item" }]);
});

test("latestTestResult returns null when a Test Result section exists but no line matches Result:", () => {
  const body = "## Test Result\nDate: 2026-07-08\n";
  expect(latestTestResult(body)).toBeNull();
});

test("parseBulletLines drops a continuation-shaped line that appears before any bullet has been emitted", () => {
  const items = parseBulletLines(["stray continuation", "- first bullet"]);
  expect(items).toEqual([{ ts: "", text: "first bullet" }]);
});

test("parseBulletLines treats a digit-led line that isn't a strict ISO timestamp as untimestamped", () => {
  const items = parseBulletLines(["- 12345: not a real timestamp"]);
  expect(items).toEqual([{ ts: "", text: "12345: not a real timestamp" }]);
});

test("replaceSection replaces only the named section, keeping later sections and History", () => {
  const body = "# T\n\n## Context\nold a\nold b\n\n## Comments\n- 2026-01-01T00:00:00Z: hi\n\n## History\n- x: created\n";
  const out = replaceSection(body, "## Context", ["new text"]);
  expect(out).toBe("# T\n\n## Context\nnew text\n\n## Comments\n- 2026-01-01T00:00:00Z: hi\n\n## History\n- x: created\n");
});

test("replaceSection appends the section when the heading is missing", () => {
  const out = replaceSection("# T\n\n## History\n- x: created\n", "## Context", ["fresh"]);
  expect(out).toContain("## Context\nfresh\n");
  expect(out).toContain("## History\n- x: created");
});
