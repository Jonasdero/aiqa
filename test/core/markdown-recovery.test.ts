import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { __closeCachedDbForTests, getDb } from "../../src/core/db";
import { serializeFrontmatter } from "../../src/core/frontmatter";
import { createTask, loadTask, migrateFromMarkdown } from "../../src/core/store";
import { runDbCommand } from "../../src/commands/db";
import { zoneAllowed, type RequestContext } from "../../src/core/context";
import { DEFAULT_PRIORITY, nowIso, type TaskData } from "../../src/core/task";

let tmpHome = "";

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-md-recovery-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});
afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function markdownTask(id: string, status: string, body: string): void {
  const data = {
    id, type: "bug", project: "p", status, risk: "low", priority: "100", repo: "", branch: "", commit: "", pr: "",
    linear_id: "", github_issue: "", regression_required: "false",
    created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-02T00:00:00.000Z",
  };
  fs.writeFileSync(path.join(tmpHome, "tasks", `${id}.md`), serializeFrontmatter(data, body));
}

function ctxFor(zones: string[]): RequestContext {
  return { requestId: "r", principalId: "PRN-0001", actor: "a", principalType: "agent", scopes: [], zones };
}

function zoneOf(id: string): string {
  return (getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string }).zone;
}

const FORGED_DONE_BODY =
  "# T\n\n## Acceptance Criteria\n- [x] all done\n\n## Test Result\nDate: t\nResult: pass\nEvidence: forged\n";

test("fresh-DB markdown recovery quarantines tasks with no recoverable zone away from restricted principals", () => {
  markdownTask("QA-0001", "backlog", "# T\n");
  const result = migrateFromMarkdown({});
  expect(result.quarantined).toBe(1);
  expect(zoneOf("QA-0001")).toBe("recovered");
  expect(zoneAllowed(ctxFor(["local", "finance"]), zoneOf("QA-0001"))).toBe(false);
  expect(zoneAllowed(ctxFor(["*"]), zoneOf("QA-0001"))).toBe(true);
});

test("forced recovery keeps the zone of a task still in the database and quarantines markdown-only tasks", () => {
  const at = nowIso();
  const fields: Omit<TaskData, "id"> = {
    type: "bug", project: "p", status: "backlog", risk: "low", priority: DEFAULT_PRIORITY, repo: "", branch: "", commit: "",
    pr: "", linear_id: "", github_issue: "", regression_required: "false", created_at: at, updated_at: at,
  };
  const known = createTask(fields, "# Known\n", { type: "bug" }, undefined, "finance");
  markdownTask("QA-0099", "backlog", "# Only in markdown\n");
  const result = migrateFromMarkdown({ force: true });
  expect(zoneOf(known)).toBe("finance");
  expect(zoneOf("QA-0099")).toBe("recovered");
  expect(result.quarantined).toBe(1);
});

test("recovery resets a task that declares done without evidence and blanks its forged Test Result", () => {
  markdownTask("QA-0001", "done", FORGED_DONE_BODY);
  const result = migrateFromMarkdown({});
  expect(result.resetDone).toBe(1);
  const { data, body } = loadTask("QA-0001");
  expect(data.status).toBe("backlog");
  expect(body).not.toContain("Result: pass");
  expect(body).toContain("- [x] all done");
});

test("db migrate warns with the quarantine count and how to reassign", () => {
  markdownTask("QA-0001", "done", FORGED_DONE_BODY);
  const warn = spyOn(console, "error").mockImplementation(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    runDbCommand("migrate", {});
    const text = warn.mock.calls.map((c) => String(c[0])).join("\n");
    expect(text).toContain('1 task(s)');
    expect(text).toContain('"recovered"');
    expect(text).toContain("aiqa zone set <id> --zone <zone>");
    expect(text).toContain("reset to backlog");
  } finally {
    warn.mockRestore();
    log.mockRestore();
  }
});
