import { test, expect } from "bun:test";
import { parseFlags } from "../src/core/flags";

test("parses --flag value pairs and ignores stray positional args", () => {
  const { flags } = parseFlags([
    "QA-0001",
    "--project",
    "photon",
    "--risk",
    "high",
    "--regression-required",
  ]);
  expect(flags.project).toBe("photon");
  expect(flags.risk).toBe("high");
  expect(flags["regression-required"]).toBe(true);
});

test("parses --flag=value syntax, including values that themselves start with --", () => {
  const { flags } = parseFlags(["--note=--force flag was broken in the UI"]);
  expect(flags.note).toBe("--force flag was broken in the UI");
});

test("existing space-separated syntax and bare-boolean-at-end-of-args are unaffected by = support", () => {
  const { flags } = parseFlags(["--project", "photon", "--regression-required"]);
  expect(flags.project).toBe("photon");
  expect(flags["regression-required"]).toBe(true);
});
