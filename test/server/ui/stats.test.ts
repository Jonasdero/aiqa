import { test, expect } from "bun:test";
import { renderStats } from "../../../src/server/ui/views/stats";
import type { StatsData } from "../../../src/server/ui/api";

function stats(overrides: Partial<StatsData> = {}): StatsData {
  return {
    total: 0,
    byStatus: [],
    byProject: [],
    regressions: 0,
    byProjectStatus: [],
    attention: [],
    ...overrides,
  };
}

test("renderStats: null stats (not yet loaded) renders a loading placeholder, not tiles or bars", () => {
  const html = renderStats(null);
  expect(html).toContain("Loading");
  expect(html).not.toContain("stat-tile");
});

test("renderStats: zero-data stats render the inline summary line with 0s and a 'no tasks yet' message per section", () => {
  const html = renderStats(stats());
  expect(html).toContain("stat-summary");
  expect(html).toContain(`<b>0</b> total`);
  expect(html).toContain(`<b>0</b> regressions`);
  expect(html).toContain("No tasks yet.");
});

test("renderStats: byStatus rows render a proportional bar width relative to the largest count", () => {
  const html = renderStats(
    stats({ total: 6, byStatus: [["backlog", 4], ["done", 2]] }),
  );
  expect(html).toContain("width:100%");
  expect(html).toContain("width:50%");
  expect(html).toContain(`class="bar-label">Backlog<`);
  expect(html).toContain(">4<");
  expect(html).toContain(">2<");
});

test("renderStats: byProject rows cycle through the fixed project color palette by index", () => {
  const html = renderStats(stats({ byProject: [["aiqa", 3], ["photon", 1]] }));
  expect(html).toContain("background:#8b93ff");
  expect(html).toContain("background:#22d3ee");
});

test("renderStats: project/status labels are HTML-escaped", () => {
  const html = renderStats(stats({ byProject: [["<b>evil</b>", 1]] }));
  expect(html).toContain("&lt;b&gt;evil&lt;/b&gt;");
  expect(html).not.toContain("<b>evil</b>");
});

test("renderStats: a single row's bar always fills to 100% (it is its own max)", () => {
  const html = renderStats(stats({ byStatus: [["in_progress", 7]] }));
  expect(html).toContain("width:100%");
  expect(html).toContain(">7<");
});

test("renderStats: needs-attention rows render a proportional bar-track/bar-fill (magnitude), not just a same-width tinted box", () => {
  const html = renderStats(stats({ attention: [["big", 18], ["small", 1]] }));
  expect(html).toContain("bar-track");
  expect(html).toContain("bar-fill");
  expect(html).toContain("width:100%"); // big (18) is the max
  expect(html).toContain(`style="width:6%"`); // small: round(1/18*100)
});

test("renderStats: carries exactly one h1 whether loading or loaded", () => {
  expect((renderStats(null).match(/<h1/g) ?? []).length).toBe(1);
  expect((renderStats(stats()).match(/<h1/g) ?? []).length).toBe(1);
});

test("renderStats: the project x state matrix header uses the same human-readable status label as the board (not raw snake_case)", () => {
  const html = renderStats(stats({ byProjectStatus: [["aiqa", [["ready_for_manual_test", 2]]]] }));
  expect(html).toContain(`class="matrix-col" style="--cell:var(--status-ready_for_manual_test, var(--fg-muted))">Ready for manual test<`);
  expect(html).not.toContain("ready_for_manual_test<");
});

// --- Task G: heatmap moved above the fold, hero tiles demoted to an inline summary --------------

test("renderStats: the project x state matrix appears before the 'Needs attention' section", () => {
  const html = renderStats(stats({ byProjectStatus: [["aiqa", [["backlog", 1]]]], attention: [["aiqa", 1]] }));
  expect(html.indexOf("matrix-scroll")).toBeLessThan(html.indexOf("Needs attention"));
});

test("renderStats: total/open/regressions numbers still appear even without the old stat-tile cards", () => {
  const html = renderStats(stats({ total: 1150, byStatus: [["backlog", 1138], ["done", 12]], regressions: 12 }));
  expect(html).not.toContain("stat-tile");
  expect(html).toContain("1150");
  expect(html).toContain("1138"); // open = total - done(closed)
  expect(html).toContain("12");
});
