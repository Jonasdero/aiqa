import { test, expect } from "bun:test";
import { renderProjects, projectRows } from "../../../src/server/ui/views/projects";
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

test("renderProjects: null stats renders a loading placeholder", () => {
  const html = renderProjects(null);
  expect(html).toContain("Loading");
  expect(html).not.toContain("project-row");
});

test("renderProjects: renders a row per project with total/open/done counts and a delete button", () => {
  const html = renderProjects(
    stats({
      byProjectStatus: [
        ["photon", [["backlog", 2], ["done", 3], ["archived", 1]]],
        ["aiqa", [["ready_for_ai", 1]]],
      ],
      attention: [],
    }),
  );
  expect(html).toContain(`class="project-name">photon<`);
  expect(html).toContain(`class="project-name">aiqa<`);
  // photon: total 6, open = backlog(2) (done+archived excluded), done 3.
  expect(html).toContain(">6 total<");
  expect(html).toContain(">2 open<");
  expect(html).toContain(">3 done<");
  expect(html).toContain(`data-action="delete-project" data-project="photon"`);
  expect(html).toContain(`data-action="delete-project" data-project="aiqa"`);
  expect(html).toContain(`class="btn danger"`);
});

test("renderProjects: attention count is shown and tints the row, and rows sort attention-desc", () => {
  const rows = projectRows(
    stats({
      byProjectStatus: [
        ["low", [["backlog", 5]]],
        ["high", [["manual_test_failed", 1]]],
      ],
      attention: [["high", 3]],
    }),
  );
  expect(rows[0].project).toBe("high");
  expect(rows[0].attention).toBe(3);

  const html = renderProjects(
    stats({
      byProjectStatus: [["high", [["manual_test_failed", 1]]]],
      attention: [["high", 3]],
    }),
  );
  expect(html).toContain("has-attention");
  expect(html).toContain("project-attention");
  expect(html).toContain(">3 need attention<");
});

test("renderProjects: a project with only 1-2 open attention items is NOT tinted red (the AA-audit found EVERY project row red, so red stopped meaning anything)", () => {
  const html = renderProjects(
    stats({
      byProjectStatus: [["low", [["manual_test_failed", 1]]]],
      attention: [["low", 1]],
    }),
  );
  expect(html).not.toContain("has-attention");
});

test("renderProjects: project names are HTML-escaped", () => {
  const html = renderProjects(stats({ byProjectStatus: [["<b>evil</b>", [["backlog", 1]]]] }));
  expect(html).toContain("&lt;b&gt;evil&lt;/b&gt;");
  expect(html).not.toContain("<b>evil</b>");
});

test("renderProjects: no projects renders an empty-state message", () => {
  const html = renderProjects(stats());
  expect(html).toContain("No projects yet.");
});

test("renderProjects: carries exactly one h1 whether loading, empty, or populated", () => {
  expect((renderProjects(null).match(/<h1/g) ?? []).length).toBe(1);
  expect((renderProjects(stats()).match(/<h1/g) ?? []).length).toBe(1);
  expect((renderProjects(stats({ byProjectStatus: [["aiqa", [["backlog", 1]]]] })).match(/<h1/g) ?? []).length).toBe(1);
});
