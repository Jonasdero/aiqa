import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { __closeCachedDbForTests } from "../../src/core/db";
import { createTask, deleteTask } from "../../src/core/store";
import { nowIso } from "../../src/core/task";

let tmpHome: string;

function base() {
  const at = nowIso();
  return {
    type: "bug" as const, project: "p", status: "backlog", risk: "med",
    priority: 100, repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: at, updated_at: at,
  };
}

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-idmono-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

// The task id was derived from MAX(seq) over the *surviving* rows of `tasks`, while the outbox is
// append-only and keys its idempotency on that id. Deleting the newest task therefore made its id
// available again, and the next `aiqa new` tried to re-mint it -- which the outbox rejects with
// DuplicateOutboxError for `task.created:task:<id>:created`. The allocator retried the same id
// forever, so ONE deleted task permanently disabled task creation for the whole store. Observed in
// the field: every create failing on `...task:QA-0945:created` with no QA-0945 in existence.
test("an id is never re-minted after its task is deleted", () => {
  const first = createTask(base(), "# first\n", { type: "bug" });
  const second = createTask(base(), "# second\n", { type: "bug" });
  expect(second).not.toBe(first);

  deleteTask(second);

  const third = createTask(base(), "# third\n", { type: "bug" });
  expect(third).not.toBe(second);
  expect(third).not.toBe(first);
});

test("creating tasks still works after the newest one is deleted repeatedly", () => {
  const ids = new Set<string>();
  for (let i = 0; i < 4; i++) {
    const id = createTask(base(), `# round ${i}\n`, { type: "bug" });
    expect(ids.has(id)).toBe(false);
    ids.add(id);
    deleteTask(id);
  }
  expect(ids.size).toBe(4);
});
