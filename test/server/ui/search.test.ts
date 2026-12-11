import { test, expect } from "bun:test";
import { renderSearch } from "../../../src/server/ui/views/search";
import type { TaskSummary } from "../../../src/server/ui/api";

function task(overrides: Partial<TaskSummary> = {}): TaskSummary {
  return {
    id: "QA-0001", type: "feature", project: "aiqa", status: "in_progress", risk: "medium", priority: 1,
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "no", created_at: "2026-07-01T00:00:00.000Z", updated_at: "2026-07-01T00:00:00.000Z",
    title: "Sample task", parent_id: null, role: "task", childProgress: null,
    ...overrides,
  };
}

test("renderSearch: results === null (no search performed yet) renders no results section at all", () => {
  const html = renderSearch("", null);
  expect(html).not.toContain("empty-state");
  expect(html).not.toContain("search-results");
});

test("renderSearch: an empty results array renders the no-results empty state with the escaped term", () => {
  const html = renderSearch("<script>", []);
  expect(html).toContain("No results for");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<script>");
});

test("renderSearch: an empty SEARCH TERM never runs a search or shows 'No results' -- it shows the syntax hint instead", () => {
  const html = renderSearch("", []);
  expect(html).not.toContain("No results for");
  expect(html).toContain("Search tasks by title, body, or project");
});

test("renderSearch: non-empty results render a card per task via cardHtml, plus a result count", () => {
  const results = [task({ id: "QA-0010", title: "First" }), task({ id: "QA-0011", title: "Second" })];
  const html = renderSearch("some", results);
  expect(html).toContain("search-results");
  expect(html).toContain("QA-0010");
  expect(html).toContain("First");
  expect(html).toContain("QA-0011");
  expect(html).toContain("Second");
  expect(html).toContain("2 results");
});

test("renderSearch: a single result reports the count in the singular", () => {
  const html = renderSearch("some", [task({ id: "QA-0010", title: "First" })]);
  expect(html).toContain("1 result<");
});

test("renderSearch: a title match is wrapped in <mark>, case-insensitively", () => {
  const html = renderSearch("boundary", [task({ id: "QA-0010", title: "Fix the Boundary matcher" })]);
  expect(html).toContain("<mark>Boundary</mark>");
});

test("renderSearch: each card shows an explicit status chip (search has no column to imply status from)", () => {
  const html = renderSearch("some", [task({ id: "QA-0010", title: "First", status: "blocked" })]);
  expect(html).toContain("card-status-chip");
  expect(html).toContain("Blocked");
});

test("renderSearch: the search term is escaped and reflected back into the input's value attribute", () => {
  const html = renderSearch(`"><img src=x>`, null);
  expect(html).toContain(`value="&quot;&gt;&lt;img src=x&gt;"`);
  expect(html).not.toContain(`value="">`);
});

test("renderSearch: the input always carries the search-input data-role regardless of state", () => {
  expect(renderSearch("", null)).toContain(`data-role="search-input"`);
  expect(renderSearch("x", [])).toContain(`data-role="search-input"`);
});

test("renderSearch: carries exactly one h1 regardless of state", () => {
  expect((renderSearch("", null).match(/<h1/g) ?? []).length).toBe(1);
  expect((renderSearch("some", [task({ id: "QA-1" })]).match(/<h1/g) ?? []).length).toBe(1);
});
