import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRegression, createTask } from "../../src/core/store";
import { __closeCachedDbForTests } from "../../src/core/db";
import { evidenceTaskDir } from "../../src/core/paths";
import { nowIso } from "../../src/core/task";
import { getTask } from "../../src/server/api";

let tmpHome: string;

function base() {
  const at = nowIso();
  return {
    type: "bug" as const,
    project: "aiqa",
    status: "backlog",
    risk: "med",
    priority: 100,
    repo: "",
    branch: "",
    commit: "",
    pr: "",
    linear_id: "",
    github_issue: "",
    regression_required: "false",
    created_at: at,
    updated_at: at,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-api-cap-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("getTask keeps the legacy response shape when no collection is truncated", () => {
  const id = createTask(base(), "# Bounded task\n", { type: "bug" });

  const result = getTask(id);

  expect(result.status).toBe(200);
  expect(Object.keys(result.json as object)).toEqual([
    "data", "body", "title", "evidence", "regressions", "parent", "children",
  ]);
  expect(result.json).not.toHaveProperty("cap");
  expect(result.json).not.toHaveProperty("truncated");
});

test("getTask caps evidence, regressions, and children and reports truncation", () => {
  const parentId = createTask({ ...base(), role: "epic" }, "# Parent\n", { type: "bug" });
  fs.mkdirSync(evidenceTaskDir(parentId), { recursive: true });
  for (let index = 1; index <= 101; index++) {
    fs.writeFileSync(path.join(evidenceTaskDir(parentId), `evidence-${String(index).padStart(4, "0")}.png`), "png");
    createRegression(parentId, {
      mode: "manual",
      command: "",
      expected: "",
      title: `Regression ${index}`,
      created_at: nowIso(),
    }, null);
    createTask({ ...base(), parent_id: parentId }, `# Child ${index}\n`, { type: "bug" });
  }

  const result = getTask(parentId);
  const json = result.json as {
    evidence: string[];
    regressions: unknown[];
    children: unknown[];
    cap?: number;
    truncated?: boolean;
  };

  expect(result.status).toBe(200);
  expect(json.evidence).toHaveLength(100);
  expect(json.regressions).toHaveLength(100);
  expect(json.children).toHaveLength(100);
  expect(json.cap).toBe(100);
  expect(json.truncated).toBe(true);
});
