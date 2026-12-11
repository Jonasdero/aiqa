import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runSimilar, similarPreview } from "../../src/commands/similar";
import { getDb } from "../../src/core/db";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-similar-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("aiqa similar (AIQA-0136) returns candidates with candidateId/title/status/score/matchedEvidence/suggestedAction and creates nothing", () => {
  const existing = runNew("bug", {
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });
  const before = countTasks();

  const result = similarPreview("photon", "Search matcher over-matches tokens", "The dialog matcher flags unrelated tokens.");

  expect(countTasks()).toBe(before);
  const match = result.candidates.find((c) => c.candidateId === existing);
  expect(match).toBeDefined();
  expect(match!.title).toBe("Boundary matcher incorrectly matches substrings");
  expect(match!.status).toBe("backlog");
  expect(typeof match!.score).toBe("number");
  expect(match!.matchedEvidence.title.length).toBeGreaterThan(0);
  expect(match!.suggestedAction).toContain("inspect/reuse candidate");
});

test("aiqa similar suggestedAction for a closed candidate points at --related-to / reopen", () => {
  const existing = runNew("bug", {
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });
  runMove(existing, "archived");

  const result = similarPreview("photon", "Search matcher over-matches tokens", "The dialog matcher flags unrelated tokens.");
  const match = result.candidates.find((c) => c.candidateId === existing);
  expect(match).toBeDefined();
  expect(match!.suggestedAction).toMatch(/completed; consider/);
  expect(match!.suggestedAction).toContain("--related-to");
});

test("runSimilar --json prints the candidates JSON and nothing is created", () => {
  runNew("bug", {
    project: "photon",
    title: "Boundary matcher incorrectly matches substrings",
    description: "The search dialog matcher over-matches tokens it should not.",
  });
  const before = countTasks();

  const logs: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { logs.push(args.join(" ")); };
  try {
    runSimilar({ project: "photon", title: "Search matcher over-matches tokens", description: "", json: true });
  } finally {
    console.log = orig;
  }
  expect(countTasks()).toBe(before);
  const parsed = JSON.parse(logs[0]) as { candidates: Array<{ candidateId: string; suggestedAction: string }> };
  expect(parsed.candidates.length).toBeGreaterThan(0);
});

test("runSimilar validates required flags", () => {
  expect(() => runSimilar({ title: "x" })).toThrow(/--project is required/);
  expect(() => runSimilar({ project: "p" })).toThrow(/--title is required/);
});

function countTasks(): number {
  const db = getDb();
  try {
    return (db.query("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
  } finally { db.close(); }
}
