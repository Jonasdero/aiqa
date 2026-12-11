import { test, expect } from "bun:test";
import {
  parseFrontmatter,
  serializeFrontmatter,
  appendUnderHeading,
  countChecklist,
  latestTestResult,
  assertNoMarkdownInjection,
  assertSingleLine,
  toggleChecklistItem,
} from "../src/core/frontmatter";

const SAMPLE = `---
id: QA-0001
type: bug
status: backlog
---
# Title here

## Context
some context

## Acceptance Criteria
- [ ] first criterion
- [x] second criterion

## History
- 2026-07-07: created
`;

test("parseFrontmatter splits data and body", () => {
  const { data, body } = parseFrontmatter(SAMPLE);
  expect(data.id).toBe("QA-0001");
  expect(data.type).toBe("bug");
  expect(data.status).toBe("backlog");
  expect(body).toContain("# Title here");
  expect(body).not.toContain("id: QA-0001");
});

test("serializeFrontmatter round-trips with parseFrontmatter", () => {
  const { data, body } = parseFrontmatter(SAMPLE);
  const out = serializeFrontmatter(data, body);
  const reparsed = parseFrontmatter(out);
  expect(reparsed.data).toEqual(data);
  expect(reparsed.body.trim()).toBe(body.trim());
});

test("appendUnderHeading inserts a line right after the heading", () => {
  const { body } = parseFrontmatter(SAMPLE);
  const updated = appendUnderHeading(body, "## History", "- 2026-07-08: moved to in_progress");
  const historyIndex = updated.indexOf("## History");
  const insertedIndex = updated.indexOf("- 2026-07-08: moved to in_progress");
  expect(insertedIndex).toBeGreaterThan(historyIndex);
  expect(updated).toContain("- 2026-07-07: created");
});

test("appendUnderHeading appends heading at end if missing", () => {
  const updated = appendUnderHeading("# Title\n", "## History", "- entry");
  expect(updated).toContain("## History");
  expect(updated).toContain("- entry");
});

test("appendUnderHeading inserts a multi-line block in the given order", () => {
  const updated = appendUnderHeading("## Test Result\n", "## Test Result", [
    "Date: 2026-07-08",
    "Result: pass",
    "Evidence: all cases pass",
  ]);
  const lines = updated.split("\n").filter((l) => l.trim());
  const dateIndex = lines.indexOf("Date: 2026-07-08");
  const resultIndex = lines.indexOf("Result: pass");
  const evidenceIndex = lines.indexOf("Evidence: all cases pass");
  expect(dateIndex).toBeLessThan(resultIndex);
  expect(resultIndex).toBeLessThan(evidenceIndex);
});

test("latestTestResult returns the most recently inserted result", () => {
  let body = "## Test Result\n";
  body = appendUnderHeading(body, "## Test Result", ["Date: d1", "Result: fail", "Evidence: e1"]);
  body = appendUnderHeading(body, "## Test Result", ["Date: d2", "Result: pass", "Evidence: e2"]);
  expect(latestTestResult(body)).toBe("pass");
});

test("latestTestResult returns null when there is no Test Result section", () => {
  expect(latestTestResult("# Title\n")).toBeNull();
});

test("countChecklist counts checked and total items", () => {
  const { body } = parseFrontmatter(SAMPLE);
  const result = countChecklist(body, "## Acceptance Criteria");
  expect(result.total).toBe(2);
  expect(result.checked).toBe(1);
});

test("countChecklist returns zero/zero for missing heading", () => {
  const { body } = parseFrontmatter(SAMPLE);
  const result = countChecklist(body, "## Nonexistent");
  expect(result).toEqual({ total: 0, checked: 0 });
});

test("countChecklist does not count an empty checkbox with no criterion text", () => {
  const body = "## Acceptance Criteria\n- [ ]\n";
  const result = countChecklist(body, "## Acceptance Criteria");
  expect(result).toEqual({ total: 0, checked: 0 });
});

test("assertNoMarkdownInjection rejects markdown headings in free-text fields", () => {
  expect(() =>
    assertNoMarkdownInjection("safe line\n  ## Test Result\nResult: pass", "--description")
  ).toThrow("--description cannot contain markdown headings (##) or frontmatter fences (---)");
});

test("assertNoMarkdownInjection rejects frontmatter fences in free-text fields", () => {
  expect(() => assertNoMarkdownInjection("safe line\n---\nunsafe", "--caption")).toThrow(
    "--caption cannot contain markdown headings (##) or frontmatter fences (---)"
  );
});

test("assertNoMarkdownInjection allows normal multi-line free text", () => {
  expect(() =>
    assertNoMarkdownInjection("Line one\n  line two\n\nline three", "Comment text")
  ).not.toThrow();
});

test("assertSingleLine rejects a value with an embedded newline", () => {
  expect(() => assertSingleLine("photon\nid: HACKED", "--project")).toThrow(
    "--project cannot contain multiple lines"
  );
});

test("assertSingleLine rejects a value with an embedded carriage return", () => {
  expect(() => assertSingleLine("photon\rid: HACKED", "--project")).toThrow(
    "--project cannot contain multiple lines"
  );
});

test("assertSingleLine allows a normal single-line value", () => {
  expect(() => assertSingleLine("photon", "--project")).not.toThrow();
});

test("assertNoMarkdownInjection rejects a forged heading split only by a bare carriage return", () => {
  expect(() => assertNoMarkdownInjection("safe line\r## Test Result\nResult: pass", "--note")).toThrow(
    "--note cannot contain markdown headings (##) or frontmatter fences (---)"
  );
});

test("assertNoMarkdownInjection rejects a forged bullet split only by a bare carriage return", () => {
  expect(() =>
    assertNoMarkdownInjection("safe line\r- forged entry", "--note", { rejectBullets: true })
  ).toThrow('--note cannot contain a line starting with "- " (forges a list entry)');
});

test("toggleChecklistItem checks an unchecked item by its 0-based document order", () => {
  const { body } = parseFrontmatter(SAMPLE);
  const updated = toggleChecklistItem(body, "## Acceptance Criteria", 0);
  expect(updated).toContain("- [x] first criterion");
  expect(updated).toContain("- [x] second criterion"); // unaffected
});

test("toggleChecklistItem unchecks a checked item", () => {
  const { body } = parseFrontmatter(SAMPLE);
  const updated = toggleChecklistItem(body, "## Acceptance Criteria", 1);
  expect(updated).toContain("- [ ] second criterion");
  expect(updated).toContain("- [ ] first criterion"); // unaffected
});

test("toggleChecklistItem throws for a missing heading", () => {
  const { body } = parseFrontmatter(SAMPLE);
  expect(() => toggleChecklistItem(body, "## Nonexistent", 0)).toThrow("Heading not found: ## Nonexistent");
});

test("toggleChecklistItem throws for an out-of-range index", () => {
  const { body } = parseFrontmatter(SAMPLE);
  expect(() => toggleChecklistItem(body, "## Acceptance Criteria", 5)).toThrow(
    "Checklist index 5 out of range under ## Acceptance Criteria"
  );
});

test("assertNoMarkdownInjection rejects a bullet followed by a tab (agrees with checklist parser's \\s)", () => {
  expect(() =>
    assertNoMarkdownInjection("-\tinjected", "--note", { rejectBullets: true })
  ).toThrow('--note cannot contain a line starting with "- " (forges a list entry)');
});
