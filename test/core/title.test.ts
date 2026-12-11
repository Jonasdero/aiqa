import { test, expect } from "bun:test";
import { titleOf } from "../../src/core/title";

test("titleOf extracts the text after \"# \" on a well-formed title line", () => {
  expect(titleOf("# My Title\n\nSome body text\n")).toBe("My Title");
});

test("titleOf returns \"(untitled)\" when the body has no top-level \"# \" heading line at all", () => {
  expect(titleOf("Just some text\n## Not a title\n")).toBe("(untitled)");
});

test("titleOf returns the first \"# \" line's text when the body contains multiple top-level heading lines", () => {
  expect(titleOf("# First\n\n# Second\n")).toBe("First");
});

test("titleOf does not match a heading-like line that has leading whitespace before the \"#\"", () => {
  expect(titleOf("  # Indented\n")).toBe("(untitled)");
});
