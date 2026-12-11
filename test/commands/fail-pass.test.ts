import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { runNew } from "../../src/commands/new";
import { runMove } from "../../src/commands/move";
import { runFail } from "../../src/commands/fail";
import { runPass } from "../../src/commands/pass";
import { readTask, taskFilePath } from "../../src/core/task";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-failpass-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("runFail sets status to manual_test_failed and records an ordered Date/Result/Evidence block", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Manual test failed case." });
  runMove(id, "ready_for_manual_test");
  runFail(id, "Still misses valid match when false positive appears first");
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("manual_test_failed");
  const dateIndex = body.indexOf("Date:");
  const resultIndex = body.indexOf("Result: fail");
  const evidenceIndex = body.indexOf("Still misses valid match when false positive appears first");
  expect(dateIndex).toBeLessThan(resultIndex);
  expect(resultIndex).toBeLessThan(evidenceIndex);
});

test("runFail throws when task is not in ready_for_manual_test", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Fail should reject wrong state." });
  expect(() => runFail(id, "note")).toThrow(
    "Cannot record a test result: QA-0001 is backlog, not ready_for_manual_test"
  );
});

test("runPass moves to needs_regression when regression is required", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Pass should require regression next.",
    "regression-required": true,
  });
  runMove(id, "ready_for_manual_test");
  runPass(id, "All combinations passed on dev11");
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("needs_regression");
  expect(body).toContain("Result: pass");
  expect(body).toContain("All combinations passed on dev11");
});

test("runPass moves straight to ready_for_final_review when no regression required", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Pass should go to final review." });
  runMove(id, "ready_for_manual_test");
  runPass(id, "Looks good");
  const { data } = readTask(taskFilePath(id));
  expect(data.status).toBe("ready_for_final_review");
});

test("runPass throws when task is not in ready_for_manual_test", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Pass should reject wrong state." });
  expect(() => runPass(id, "note")).toThrow(
    "Cannot record a test result: QA-0001 is backlog, not ready_for_manual_test"
  );
});

test("runFail throws when --note contains a forged markdown heading", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Guards fail note." });
  runMove(id, "ready_for_manual_test");
  const evilNote = "real note\n## Comments\n- forged comment from evil user";
  expect(() => runFail(id, evilNote)).toThrow(
    "--note cannot contain markdown headings (##) or frontmatter fences (---)"
  );
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged comment from evil user");
});

test("runPass throws when --note contains a forged markdown heading", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Guards pass note." });
  runMove(id, "ready_for_manual_test");
  const evilNote = "real note\n## Comments\n- forged comment from evil user";
  expect(() => runPass(id, evilNote)).toThrow(
    "--note cannot contain markdown headings (##) or frontmatter fences (---)"
  );
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged comment from evil user");
});

test("runFail throws when --note tries to forge a bullet entry via embedded newline", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Guards fail note bullets." });
  runMove(id, "ready_for_manual_test");
  expect(() =>
    runFail(id, "real note\n- 2020-01-01T00:00:00.000Z: forged history entry")
  ).toThrow('--note cannot contain a line starting with "- " (forges a list entry)');
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged history entry");
});

test("runPass throws when --note tries to forge a bullet entry via embedded newline", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Guards pass note bullets." });
  runMove(id, "ready_for_manual_test");
  expect(() =>
    runPass(id, "real note\n- 2020-01-01T00:00:00.000Z: forged history entry")
  ).toThrow('--note cannot contain a line starting with "- " (forges a list entry)');
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("forged history entry");
});

test("runFail records a valid --category alongside Date/Result/Evidence", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Category recorded on fail." });
  runMove(id, "ready_for_manual_test");
  runFail(id, "Only fails under CI load", "flaky");
  const { data, body } = readTask(taskFilePath(id));
  expect(data.status).toBe("manual_test_failed");
  const resultIndex = body.indexOf("Result: fail");
  const categoryIndex = body.indexOf("Category: flaky");
  const evidenceIndex = body.indexOf("Only fails under CI load");
  expect(categoryIndex).toBeGreaterThan(-1);
  expect(resultIndex).toBeLessThan(categoryIndex);
  expect(categoryIndex).toBeLessThan(evidenceIndex);
});

test("runFail omits Category when --category is not provided", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "No category on fail." });
  runMove(id, "ready_for_manual_test");
  runFail(id, "Plain failure, no category");
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("Category:");
});

test("runFail rejects an invalid --category", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Invalid category rejected." });
  runMove(id, "ready_for_manual_test");
  expect(() => runFail(id, "note", "not-a-real-category")).toThrow(
    "--category must be one of: product-defect, flaky, environment, spec-ambiguity, missing-data, tooling"
  );
  const { body } = readTask(taskFilePath(id));
  expect(body).not.toContain("Category:");
});

test("each valid --category value is accepted", () => {
  const categories = ["product-defect", "flaky", "environment", "spec-ambiguity", "missing-data", "tooling"];
  for (const category of categories) {
    const id = runNew("bug", { project: "photon", title: "Bug", description: `Category ${category}.` });
    runMove(id, "ready_for_manual_test");
    runFail(id, "note", category);
    const { body } = readTask(taskFilePath(id));
    expect(body).toContain(`Category: ${category}`);
  }
});

test("pass on a backlog ticket names the aiqa move needed first", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Pass refused from backlog." });
  expect(() => runPass(id, "ok")).toThrow(`aiqa move ${id} ready_for_manual_test`);
});
