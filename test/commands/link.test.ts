import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runLink } from "../../src/commands/link";
import { loadTask, relatedOf } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-link-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("runLink with --parent links the child to the epic", () => {
  const epic = runNew("feature", { project: "photon", title: "Epic", description: "An epic.", role: "epic" });
  const child = runNew("feature", { project: "photon", title: "Child", description: "A child task." });

  runLink(child, { parentId: epic });

  expect(loadTask(child).data.parent_id).toBe(epic);
});

test("runLink with --detach clears an existing parent link", () => {
  const epic = runNew("feature", { project: "photon", title: "Epic", description: "An epic.", role: "epic" });
  const child = runNew("feature", { project: "photon", title: "Child", description: "A child task." });
  runLink(child, { parentId: epic });

  runLink(child, { detach: true });

  expect(loadTask(child).data.parent_id).toBeNull();
});

test("runLink rejects a parent id that does not exist", () => {
  const child = runNew("feature", { project: "photon", title: "Child", description: "A child task." });
  expect(() => runLink(child, { parentId: "QA-9999" })).toThrow(/does not exist/);
});

test("runLink rejects a parent that is not role epic", () => {
  const notEpic = runNew("feature", { project: "photon", title: "Not an epic", description: "An ordinary task." });
  const child = runNew("feature", { project: "photon", title: "Child", description: "A child task." });
  expect(() => runLink(child, { parentId: notEpic })).toThrow(/must have role "epic"/);
});

test("runLink rejects an unknown child id", () => {
  const epic = runNew("feature", { project: "photon", title: "Epic", description: "An epic.", role: "epic" });
  expect(() => runLink("QA-9999", { parentId: epic })).toThrow(/Task not found: QA-9999/);
});

test("runLink with --related records a symmetric related-to link visible from either side", () => {
  const a = runNew("feature", { project: "photon", title: "A", description: "First task." });
  const b = runNew("feature", { project: "photon", title: "B", description: "Second task." });

  runLink(a, { relatedId: b });

  expect(relatedOf(a).map((r) => r.id)).toEqual([b]);
  expect(relatedOf(b).map((r) => r.id)).toEqual([a]);
});

test("runLink with --related rejects an unknown related id", () => {
  const a = runNew("feature", { project: "photon", title: "A", description: "First task." });
  expect(() => runLink(a, { relatedId: "QA-9999" })).toThrow(/Task not found: QA-9999/);
});

test("runLink with --related rejects an unknown child id", () => {
  const b = runNew("feature", { project: "photon", title: "B", description: "Second task." });
  expect(() => runLink("QA-9999", { relatedId: b })).toThrow(/Task not found: QA-9999/);
});
