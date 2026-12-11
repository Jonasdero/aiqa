import { expect, test } from "bun:test";
import type { Papercut } from "../../../src/core/papercut";
import { DEFAULT_PAPERCUT_FILTERS, papercutGroups, renderPapercuts } from "../../../src/server/ui/views/papercuts";

const NOW = new Date("2026-11-23T00:00:00Z");
const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000).toISOString();

function pc(over: Partial<Papercut>): Papercut {
  return {
    id: "PC-0001", createdAt: daysAgo(1), source: "human", category: "workflow", message: "m", status: "open",
    project: "a", occurrences: 1, lastSeenAt: daysAgo(1), ...over,
  };
}

test("papercutGroups: filters by category, age and text; groups with most stale items first, oldest first inside", () => {
  const list = [
    pc({ id: "PC-0001", project: "a", createdAt: daysAgo(1) }),
    pc({ id: "PC-0002", project: "b", createdAt: daysAgo(20) }),
    pc({ id: "PC-0003", project: "b", createdAt: daysAgo(40) }),
    pc({ id: "PC-0004", project: "c", createdAt: daysAgo(10), category: "setup", message: "needle here" }),
  ];
  const f = DEFAULT_PAPERCUT_FILTERS;
  const all = papercutGroups(list, f, NOW);
  expect(all.map((g) => g.project)).toEqual(["b", "a", "c"]);
  expect(all[0].items.map((p) => p.id)).toEqual(["PC-0003", "PC-0002"]);
  expect(all[0].stale).toBe(2);

  expect(papercutGroups(list, { ...f, minAgeDays: 14 }, NOW).flatMap((g) => g.items.map((p) => p.id))).toEqual(["PC-0003", "PC-0002"]);
  expect(papercutGroups(list, { ...f, project: "b" }, NOW).map((g) => g.project)).toEqual(["b"]);
  expect(papercutGroups(list, { ...f, category: "setup" }, NOW).map((g) => g.project)).toEqual(["c"]);
  expect(papercutGroups(list, { ...f, search: "NEEDLE" }, NOW).map((g) => g.project)).toEqual(["c"]);
  expect(papercutGroups(list, { ...f, search: "pc-0002" }, NOW).map((g) => g.project)).toEqual(["b"]);
});

test("renderPapercuts escapes untrusted papercut text", () => {
  const evil = `<img src=x onerror=alert(1)>`;
  const html = renderPapercuts([pc({ message: evil, suspectedCause: evil, project: evil })], DEFAULT_PAPERCUT_FILTERS, NOW);
  expect(html).not.toContain("<img");
  expect(html).toContain("&lt;img");
});

test("renderPapercuts shows suspected cause only when the row is expanded, and project counts in the select", () => {
  const list = [pc({ suspectedCause: "why" }), pc({ id: "PC-0002", project: "b" })];
  expect(renderPapercuts(list, DEFAULT_PAPERCUT_FILTERS, NOW)).not.toContain("Suspected cause");
  const open = renderPapercuts(list, DEFAULT_PAPERCUT_FILTERS, NOW, new Set(["PC-0001"]));
  expect(open).toContain("Suspected cause: why");
  expect(open).toContain(">a (1)<");
});

test("renderPapercuts shows actions only for open papercuts and an empty state", () => {
  expect(renderPapercuts([pc({})], DEFAULT_PAPERCUT_FILTERS, NOW)).toContain('data-action="pc-ignore"');
  expect(renderPapercuts([pc({ status: "resolved" })], { ...DEFAULT_PAPERCUT_FILTERS, status: "resolved" }, NOW)).not.toContain("pc-ignore");
  expect(renderPapercuts([], DEFAULT_PAPERCUT_FILTERS, NOW)).toContain("No open papercuts match");
});
