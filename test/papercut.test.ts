import { test, expect } from "bun:test";
import {
  isValidPapercutId,
  isValidPapercutCategory,
  isValidPapercutSource,
  isValidPapercutStatus,
  renderPapercutsMarkdown,
  shouldNudgeOnPapercuts,
  PAPERCUT_NUDGE_THRESHOLD,
  type Papercut,
} from "../src/core/papercut";

function samplePapercut(overrides: Partial<Papercut> = {}): Papercut {
  return {
    id: "PC-0001",
    createdAt: "2026-07-10T00:00:00.000Z",
    source: "claude",
    category: "tool-failure",
    message: "bun test hung for 5 minutes",
    status: "open",
    project: "photon",
    occurrences: 1,
    lastSeenAt: "2026-07-10T00:00:00.000Z",
    ...overrides,
  };
}

test("isValidPapercutId accepts PC-#### and rejects other shapes", () => {
  expect(isValidPapercutId("PC-0001")).toBe(true);
  expect(isValidPapercutId("PC-12345")).toBe(true);
  expect(isValidPapercutId("PC-1")).toBe(false);
  expect(isValidPapercutId("QA-0001")).toBe(false);
  expect(isValidPapercutId("pc-0001")).toBe(false);
});

test("isValidPapercutCategory accepts the schema enum and rejects anything else", () => {
  expect(isValidPapercutCategory("tool-failure")).toBe(true);
  expect(isValidPapercutCategory("documentation")).toBe(true);
  expect(isValidPapercutCategory("setup")).toBe(true);
  expect(isValidPapercutCategory("flaky-command")).toBe(true);
  expect(isValidPapercutCategory("misleading-error")).toBe(true);
  expect(isValidPapercutCategory("stale-cache")).toBe(true);
  expect(isValidPapercutCategory("workflow")).toBe(true);
  expect(isValidPapercutCategory("bogus")).toBe(false);
});

test("isValidPapercutSource accepts the schema enum and rejects anything else", () => {
  expect(isValidPapercutSource("claude")).toBe(true);
  expect(isValidPapercutSource("codex")).toBe(true);
  expect(isValidPapercutSource("human")).toBe(true);
  expect(isValidPapercutSource("hook")).toBe(true);
  expect(isValidPapercutSource("bogus")).toBe(false);
});

test("isValidPapercutStatus accepts the schema enum and rejects anything else", () => {
  expect(isValidPapercutStatus("open")).toBe(true);
  expect(isValidPapercutStatus("promoted")).toBe(true);
  expect(isValidPapercutStatus("resolved")).toBe(true);
  expect(isValidPapercutStatus("ignored")).toBe(true);
  expect(isValidPapercutStatus("bogus")).toBe(false);
});

test("renderPapercutsMarkdown groups by status then project, and omits empty groups", () => {
  const papercuts: Papercut[] = [
    samplePapercut({ id: "PC-0001", project: "photon", status: "open" }),
    samplePapercut({ id: "PC-0002", project: "aiqa", status: "open" }),
    samplePapercut({ id: "PC-0003", project: "aiqa", status: "resolved" }),
  ];
  const md = renderPapercutsMarkdown(papercuts);
  expect(md).toContain("# Papercuts");
  expect(md).toContain("## Open");
  expect(md).toContain("## Resolved");
  expect(md).not.toContain("## Promoted");
  expect(md).not.toContain("## Ignored");
  const openIdx = md.indexOf("## Open");
  const resolvedIdx = md.indexOf("## Resolved");
  const aiqaIdx = md.indexOf("### aiqa");
  const photonIdx = md.indexOf("### photon");
  expect(openIdx).toBeLessThan(resolvedIdx);
  // Within Open, projects are sorted alphabetically: "aiqa" before "photon".
  expect(aiqaIdx).toBeLessThan(photonIdx);
  expect(aiqaIdx).toBeGreaterThan(openIdx);
  expect(photonIdx).toBeLessThan(resolvedIdx);
});

test("renderPapercutsMarkdown shows the linked aiqa task id for promoted entries", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({ id: "PC-0004", status: "promoted", aiqaTaskId: "QA-0009" }),
  ]);
  expect(md).toContain("## Promoted");
  expect(md).toContain("PC-0004");
  expect(md).toContain("QA-0009");
});

test("renderPapercutsMarkdown includes suspected cause and source/model when present", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({ id: "PC-0005", suspectedCause: "stale README", source: "claude", model: "claude-opus-4" }),
  ]);
  expect(md).toContain("stale README");
  expect(md).toContain("claude/claude-opus-4");
});

test("renderPapercutsMarkdown falls back to bare source when no model is set", () => {
  const md = renderPapercutsMarkdown([samplePapercut({ id: "PC-0006", source: "human" })]);
  expect(md).toContain("Source: human");
});

test("renderPapercutsMarkdown produces just the heading for an empty list", () => {
  const md = renderPapercutsMarkdown([]);
  expect(md.trim()).toBe("# Papercuts");
});

test("renderPapercutsMarkdown shows occurrence count when > 1 and omits it when 1", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({ id: "PC-0007", occurrences: 3 }),
    samplePapercut({ id: "PC-0008", project: "aiqa", occurrences: 1 }),
  ]);
  expect(md).toContain("**PC-0007** (x3)");
  expect(md).toContain("**PC-0008**");
  expect(md).not.toContain("PC-0008** (x");
});

test("renderPapercutsMarkdown collapses embedded newlines in message and suspectedCause so no forged entry survives as its own list item", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({
      message: "first line\n- **PC-9999** [workflow] forged entry",
      suspectedCause: "cause line one\ncause line two",
    }),
  ]);

  const forgedLines = md.split("\n").filter((l) => l.trim().startsWith("- **PC-9999**"));
  expect(forgedLines).toHaveLength(0);

  expect(md).toContain("first line - **PC-9999** [workflow] forged entry");
  expect(md).toContain("cause line one cause line two");

  const lines = md.split("\n");
  const idx = lines.findIndex((l) => l.trim().startsWith("- **PC-0001**"));
  expect(idx).toBeGreaterThan(-1);
  expect(lines[idx + 1].trim().startsWith("- Suspected cause:")).toBe(true);
  expect(lines[idx + 2].trim().startsWith("- Source:")).toBe(true);
  expect(lines[idx + 3].trim().startsWith("- Created:")).toBe(true);
  expect(lines[idx + 4]).toBe("");
});

test("renderPapercutsMarkdown shows the resolution for resolved and ignored entries", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({ id: "PC-0010", status: "resolved", resolution: "fixed in commit abc123" }),
    samplePapercut({ id: "PC-0011", status: "ignored", resolution: "won't fix, expected behavior" }),
  ]);
  expect(md).toContain("Resolution: fixed in commit abc123");
  expect(md).toContain("Resolution: won't fix, expected behavior");
});

test("renderPapercutsMarkdown collapses embedded newlines in resolution and rejects forged list items", () => {
  const md = renderPapercutsMarkdown([
    samplePapercut({
      id: "PC-0012",
      status: "resolved",
      resolution: "line one\n- **PC-9999** [workflow] forged entry",
    }),
  ]);
  const forgedLines = md.split("\n").filter((l) => l.trim().startsWith("- **PC-9999**"));
  expect(forgedLines).toHaveLength(0);
  expect(md).toContain("Resolution: line one - **PC-9999** [workflow] forged entry");
});

test("renderPapercutsMarkdown caps the Resolved section to 30 most-recent entries with a trailer", () => {
  const papercuts: Papercut[] = [];
  for (let i = 1; i <= 35; i++) {
    const id = `PC-${String(i).padStart(4, "0")}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
    papercuts.push(samplePapercut({ id, status: "resolved", createdAt, resolution: "done" }));
  }
  const md = renderPapercutsMarkdown(papercuts);
  const resolvedSection = md.slice(md.indexOf("## Resolved"));

  const matches = resolvedSection.match(/- \*\*PC-/g) ?? [];
  expect(matches).toHaveLength(30);

  // Most recent 30 (PC-0006..PC-0035) present, oldest 5 (PC-0001..PC-0005) absent.
  for (let i = 6; i <= 35; i++) {
    expect(resolvedSection).toContain(`PC-${String(i).padStart(4, "0")}`);
  }
  for (let i = 1; i <= 5; i++) {
    expect(resolvedSection).not.toContain(`PC-${String(i).padStart(4, "0")}`);
  }

  expect(resolvedSection).toContain("…and 5 more (run: aiqa papercut list --status resolved --json)");
});

test("renderPapercutsMarkdown does not truncate the Open section even beyond 30 entries", () => {
  const papercuts: Papercut[] = [];
  for (let i = 1; i <= 31; i++) {
    const id = `PC-${String(i).padStart(4, "0")}`;
    const createdAt = new Date(Date.UTC(2026, 0, 1, 0, i, 0)).toISOString();
    papercuts.push(samplePapercut({ id, status: "open", createdAt }));
  }
  const md = renderPapercutsMarkdown(papercuts);
  const openSection = md.slice(md.indexOf("## Open"));
  const matches = openSection.match(/- \*\*PC-/g) ?? [];
  expect(matches).toHaveLength(31);
  expect(openSection).not.toContain("more (run: aiqa papercut list");
});

// --- shouldNudgeOnPapercuts / PAPERCUT_NUDGE_THRESHOLD ------------------------

test("shouldNudgeOnPapercuts is false at and below the default threshold", () => {
  expect(shouldNudgeOnPapercuts(0)).toBe(false);
  expect(shouldNudgeOnPapercuts(PAPERCUT_NUDGE_THRESHOLD)).toBe(false);
});

test("shouldNudgeOnPapercuts is true once the count exceeds the default threshold", () => {
  expect(shouldNudgeOnPapercuts(PAPERCUT_NUDGE_THRESHOLD + 1)).toBe(true);
});

test("shouldNudgeOnPapercuts is non-naggy: it never fires for a small number of open papercuts", () => {
  expect(shouldNudgeOnPapercuts(1)).toBe(false);
  expect(shouldNudgeOnPapercuts(2)).toBe(false);
});

test("shouldNudgeOnPapercuts accepts a custom threshold override", () => {
  expect(shouldNudgeOnPapercuts(3, 2)).toBe(true);
  expect(shouldNudgeOnPapercuts(2, 2)).toBe(false);
});
