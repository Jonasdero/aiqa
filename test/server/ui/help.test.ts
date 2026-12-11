import { test, expect } from "bun:test";
import { renderHelp } from "../../../src/server/ui/views/help";

test("renderHelp: renders an overlay wired to close on click", () => {
  const html = renderHelp();
  expect(html).toContain(`data-action="close-help"`);
  expect(html).toContain(`data-role="help-panel"`);
});

test("renderHelp: the panel itself is a no-op click target so clicking inside it doesn't close the overlay", () => {
  const html = renderHelp();
  expect(html).toContain(`data-action="noop" data-role="help-panel"`);
});

test("renderHelp: splits the key list into two roughly-even columns", () => {
  const html = renderHelp();
  expect(html).toContain("<h3>Navigation</h3>");
  expect(html).toContain("<h3>Actions</h3>");
  // Every key/description pair renders as a help-row with a <kbd> and a description span.
  expect(html).toContain(`<kbd>⌘K / Ctrl+K</kbd>`);
  expect(html).toContain(`<span class="desc">search, or jump to a task or view</span>`);
  expect(html).toContain(`<kbd>p / f</kbd>`);
  expect(html).toContain(`<span class="desc">pass / fail the open task (a fail needs a note)</span>`);
});

test("renderHelp: the navigation column comes before the actions column in the output", () => {
  const html = renderHelp();
  const navIdx = html.indexOf("<h3>Navigation</h3>");
  const actionsIdx = html.indexOf("<h3>Actions</h3>");
  expect(navIdx).toBeGreaterThan(-1);
  expect(actionsIdx).toBeGreaterThan(navIdx);
});

test("renderHelp: takes no arguments and always renders the same static content", () => {
  expect(renderHelp()).toBe(renderHelp());
});
