import { test, expect } from "bun:test";
import {
  formatRelativeTime,
  parseBulletLines,
  parseSections,
  escapeHtml,
  statusLabel,
  STATUSES,
} from "../../../src/server/ui/util";
import { filterPaletteItems } from "../../../src/server/ui/views/palette";
import type { TaskSummary } from "../../../src/server/ui/api";

test("formatRelativeTime says just now for a timestamp within the last 45 seconds", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2026-07-10T11:59:30.000Z", now)).toBe("just now");
});

test("formatRelativeTime reports minutes ago", () => {
  const now = Date.parse("2026-07-10T12:10:00.000Z");
  expect(formatRelativeTime("2026-07-10T12:05:00.000Z", now)).toBe("5 minutes ago");
});

test("formatRelativeTime singularizes 1 minute", () => {
  const now = Date.parse("2026-07-10T12:01:00.000Z");
  expect(formatRelativeTime("2026-07-10T12:00:00.000Z", now)).toBe("1 minute ago");
});

test("formatRelativeTime reports hours ago", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2026-07-10T09:00:00.000Z", now)).toBe("3 hours ago");
});

test("formatRelativeTime reports days ago below the threshold", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2026-07-08T12:00:00.000Z", now)).toBe("2 days ago");
});

test("formatRelativeTime falls back to an absolute date beyond the threshold", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2026-06-01T12:00:00.000Z", now)).toBe("Jun 1");
});

test("formatRelativeTime includes the year for an absolute date outside the current year", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2025-01-01T12:00:00.000Z", now)).toBe("Jan 1, 2025");
});

test("formatRelativeTime clamps a future timestamp (clock skew) to just now", () => {
  const now = Date.parse("2026-07-10T12:00:00.000Z");
  expect(formatRelativeTime("2026-07-10T12:05:00.000Z", now)).toBe("just now");
});

test("formatRelativeTime returns the raw string for an unparseable timestamp", () => {
  expect(formatRelativeTime("not-a-date", Date.now())).toBe("not-a-date");
});

test("parseBulletLines splits a leading ISO timestamp off a bullet entry", () => {
  const out = parseBulletLines(["- 2026-07-08T10:00:00.000Z: did the thing"]);
  expect(out).toEqual([{ ts: "2026-07-08T10:00:00.000Z", text: "did the thing" }]);
});

test("parseBulletLines keeps a bullet without a timestamp intact", () => {
  const out = parseBulletLines(["- plain entry, no timestamp"]);
  expect(out).toEqual([{ ts: "", text: "plain entry, no timestamp" }]);
});

test("parseBulletLines folds continuation lines onto the preceding bullet's text", () => {
  const out = parseBulletLines(["- 2026-07-08T10:00:00.000Z: first line", "second line", "third line"]);
  expect(out).toEqual([{ ts: "2026-07-08T10:00:00.000Z", text: "first line\nsecond line\nthird line" }]);
});

test("parseBulletLines skips blank lines", () => {
  const out = parseBulletLines(["", "- one", "", "- two", ""]);
  expect(out).toEqual([{ ts: "", text: "one" }, { ts: "", text: "two" }]);
});

test("parseSections splits a body into heading -> lines", () => {
  const body = "# Title\n\n## Context\nsome context\n\n## Acceptance Criteria\n- [ ] a\n- [x] b\n";
  const sections = parseSections(body);
  expect(sections.get("Context")).toEqual(["some context", ""]);
  expect(sections.get("Acceptance Criteria")).toEqual(["- [ ] a", "- [x] b", ""]);
});

test("parseSections returns an empty map when there are no headings", () => {
  expect(parseSections("just some text\nno headings here\n").size).toBe(0);
});

test("escapeHtml escapes all five reserved characters", () => {
  expect(escapeHtml(`<script>alert("x & 'y'")</script>`)).toBe(
    "&lt;script&gt;alert(&quot;x &amp; &#39;y&#39;&quot;)&lt;/script&gt;"
  );
});

function summary(overrides: Partial<TaskSummary>): TaskSummary {
  return {
    id: "QA-0001", type: "bug", project: "photon", status: "backlog", risk: "low", priority: 100,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "", updated_at: "", title: "Untitled",
    parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

test("filterPaletteItems returns goto items plus up to 20 tasks when the query is empty", () => {
  const tasks = Array.from({ length: 25 }, (_, i) => summary({ id: `QA-${1000 + i}`, title: `Task ${i}` }));
  const items = filterPaletteItems("", tasks);
  const gotoItems = items.filter((i) => i.kind === "goto");
  const taskItems = items.filter((i) => i.kind === "task");
  expect(gotoItems.length).toBe(8);
  expect(taskItems.length).toBe(20);
});

test("filterPaletteItems matches a task by id or title, case-insensitively", () => {
  const tasks = [summary({ id: "QA-1234", title: "Fix the boundary matcher" }), summary({ id: "QA-5678", title: "Unrelated" })];
  const items = filterPaletteItems("boundary", tasks);
  const taskItems = items.filter((i): i is { kind: "task"; task: TaskSummary } => i.kind === "task");
  expect(taskItems.map((i) => i.task.id)).toEqual(["QA-1234"]);
});

test("filterPaletteItems matches goto entries by label", () => {
  const items = filterPaletteItems("board", []);
  const gotoItems = items.filter((i) => i.kind === "goto");
  expect(gotoItems.length).toBe(1);
});

// --- statusLabel: one human-readable casing shared by every renderer -------

test("statusLabel: renders a known status as a short human-readable phrase, not SCREAMING_SNAKE_CASE", () => {
  expect(statusLabel("ready_for_manual_test")).toBe("Ready for manual test");
});

test("statusLabel: covers every core workflow status with a real label (never falls back to the raw enum string)", () => {
  for (const status of STATUSES) {
    const label = statusLabel(status);
    expect(label).not.toBe(status);
    expect(label).not.toMatch(/_/);
  }
});

test("statusLabel: an unrecognized status still gets a readable fallback rather than raw SCREAMING_SNAKE_CASE", () => {
  expect(statusLabel("some_new_status")).toBe("Some new status");
});
