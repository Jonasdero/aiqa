import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { runNew } from "../../src/commands/new";
import { taskFilePath, type TaskData } from "../../src/core/task";
import { serializeFrontmatter } from "../../src/core/frontmatter";
import { getDb } from "../../src/core/db";
import { createTask, getTaskPolicy, importFromMarkdown, migrateFromMarkdown, relatedOf } from "../../src/core/store";
import { defaultPolicyForRisk, LEGACY_POLICY, POLICY_KEYS } from "../../src/core/policy";
import type { RequestContext } from "../../src/core/context";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-new-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

test("creates a bug task file with backlog status", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Boundary matcher bug",
    description: "PROD-1 incorrectly matches PROD-12 in the search dialog.",
    risk: "high",
  });
  expect(id).toBe("QA-0001");
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("status: backlog");
  expect(raw).toContain("type: bug");
  expect(raw).toContain("project: photon");
  expect(raw).toContain("risk: high");
  expect(raw).toContain("# Boundary matcher bug");
  expect(raw).toContain("## Context\nPROD-1 incorrectly matches PROD-12 in the search dialog.");
});

test("defaults risk to medium and regression_required to false when omitted", () => {
  const id = runNew("feature", {
    project: "titan",
    title: "New export flow",
    description: "Users need a CSV export from the review screen.",
  });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("risk: medium");
  expect(raw).toContain("regression_required: false");
  expect(raw).toContain("priority: 100");
});

test("sets regression_required true when --regression-required passed", () => {
  const id = runNew("bug", {
    project: "delta",
    title: "Cache bug",
    description: "A stale cache survives after logout.",
    "regression-required": true,
  });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("regression_required: true");
});

test("--regression-required false does not force regression_required true", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Regression remains optional here.",
    "regression-required": "false",
  });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("regression_required: false");
});

test("--regression-required with no value (boolean true) sets regression_required true", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Bug",
    description: "Regression is required.",
    "regression-required": true,
  });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("regression_required: true");
});

test("throws when --project is missing", () => {
  expect(() => runNew("bug", { title: "No project", description: "Missing project." })).toThrow(
    "--project is required"
  );
});

test("throws when --project is whitespace-only", () => {
  expect(() => runNew("bug", { project: "   ", title: "No project", description: "Missing project." })).toThrow(
    "--project is required"
  );
});

test("throws when --title is missing", () => {
  expect(() => runNew("bug", { project: "photon", description: "Missing title." })).toThrow(
    "--title is required"
  );
});

test("throws when --title is whitespace-only", () => {
  expect(() => runNew("bug", { project: "photon", title: "   ", description: "Missing title." })).toThrow(
    "--title is required"
  );
});

test("throws when --description is missing", () => {
  expect(() => runNew("bug", { project: "photon", title: "Missing description" })).toThrow(
    "--description is required"
  );
});

test("throws when --description is whitespace-only", () => {
  expect(() =>
    runNew("bug", { project: "photon", title: "Missing description", description: "   " })
  ).toThrow("--description is required");
});

test("throws when --description tries to inject markdown headings", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Injected description",
      description: "safe text\n\n## Test Result\nResult: pass",
    })
  ).toThrow("--description cannot contain markdown headings (##) or frontmatter fences (---)");
});

test("increments IDs across successive calls", () => {
  const first = runNew("bug", { project: "photon", title: "First", description: "First description." });
  const second = runNew("bug", {
    project: "photon",
    title: "Second",
    description: "Second description.",
  });
  expect(first).toBe("QA-0001");
  expect(second).toBe("QA-0002");
});

test("throws when --title contains an embedded newline that could forge a fake body section", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Evil title\n## Test Result\nResult: pass",
      description: "Attempts to forge a passing test result via the title.",
    })
  ).toThrow("--title cannot contain multiple lines");
  expect(fs.readdirSync(path.join(tmpHome, "tasks")).length).toBe(0);
});

test("throws when --project contains an embedded newline that could forge a frontmatter field", () => {
  expect(() =>
    runNew("bug", {
      project: "photon\nid: HACKED",
      title: "Bug",
      description: "Attempts to overwrite the task id via --project.",
    })
  ).toThrow("--project cannot contain multiple lines");
  expect(fs.readdirSync(path.join(tmpHome, "tasks")).length).toBe(0);
});

test("throws when --risk contains an embedded newline", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Bug",
      description: "Attempts to inject via --risk.",
      risk: "high\nid: HACKED",
    })
  ).toThrow("--risk cannot contain multiple lines");
});

test("throws when --risk is not one of low/medium/high/regulated (P2-14)", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Bug",
      description: "Rejects an unrecognized risk level.",
      risk: "extreme",
    })
  ).toThrow("--risk must be one of: low, medium, high, regulated");
});

test("throws when --repo contains an embedded newline", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Bug",
      description: "Attempts to inject via --repo.",
      repo: "aiqa\nid: HACKED",
    })
  ).toThrow("--repo cannot contain multiple lines");
});

test("throws when --branch contains an embedded newline", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Bug",
      description: "Attempts to inject via --branch.",
      branch: "main\nid: HACKED",
    })
  ).toThrow("--branch cannot contain multiple lines");
});

test("new records a 'new' event and is queryable by id", () => {
  const id = runNew("bug", { project: "photon", title: "Evented", description: "desc." });
  const db = getDb();
  const row = db.query("SELECT command FROM events WHERE task_id=?").get(id) as { command: string };
  db.close();
  expect(row.command).toBe("new");
});

test("--role epic creates an epic task", () => {
  const id = runNew("feature", {
    project: "photon",
    title: "Search overhaul",
    description: "Umbrella epic for the search rework.",
    role: "epic",
  });
  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).toContain("role: epic");
});

test("throws when --role is not epic or task", () => {
  expect(() =>
    runNew("feature", {
      project: "photon",
      title: "Bad role",
      description: "Rejects an unrecognized role.",
      role: "boss",
    })
  ).toThrow('--role must be "epic" (or "task", the default)');
});

test("--parent links a new subtask to an existing epic", () => {
  const epic = runNew("feature", {
    project: "photon",
    title: "Search overhaul",
    description: "Umbrella epic for the search rework.",
    role: "epic",
  });
  const child = runNew("feature", {
    project: "photon",
    title: "Add fuzzy matching",
    description: "Subtask of the search overhaul epic.",
    "no-dup-check": true,
    parent: epic,
  });
  const raw = fs.readFileSync(taskFilePath(child), "utf-8");
  expect(raw).toContain(`parent_id: ${epic}`);
});

test("--parent rejects a parent id that does not exist, with a clear error", () => {
  expect(() =>
    runNew("feature", {
      project: "photon",
      title: "Orphan subtask",
      description: "Attempts to attach to a nonexistent parent.",
      parent: "QA-9999",
    })
  ).toThrow(/does not exist/);
});

test("--parent rejects a parent that is not role epic, with a clear error", () => {
  const notEpic = runNew("feature", {
    project: "photon",
    title: "Not an epic",
    description: "An ordinary task.",
  });
  expect(() =>
    runNew("feature", {
      project: "photon",
      title: "Subtask",
      description: "Attempts to attach to a non-epic parent.",
      parent: notEpic,
    })
  ).toThrow(/must have role "epic"/);
});

test("--related-to records a related-to link visible from both tasks (FEAT-08 / QA-0060)", () => {
  const a = runNew("feature", { project: "photon", title: "A", description: "First task." });
  const b = runNew("feature", {
    project: "photon",
    title: "B",
    description: "Second task.",
    "related-to": a,
  });

  expect(relatedOf(a).map((r) => r.id)).toEqual([b]);
  expect(relatedOf(b).map((r) => r.id)).toEqual([a]);
});

test("--related-to rejects a task id that does not exist", () => {
  expect(() =>
    runNew("feature", {
      project: "photon",
      title: "Orphan related-to",
      description: "Attempts to relate to a nonexistent task.",
      "related-to": "QA-9999",
    })
  ).toThrow(/Task not found: QA-9999/);
});

test("refuses (does not warn-and-create) when a similar-worded open task already exists (FEAT-08 / QA-0060)", () => {
  const existing = runNew("bug", {
    project: "photon",
    title: "Boundary matcher incorrectly matches PROD-12",
    description: "The search dialog boundary matcher matches substrings it should not.",
  });

  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Boundary matcher bug in search dialog",
      description: "The boundary matcher in the search dialog matches too broadly.",
    })
  ).toThrow(new RegExp(`Possible duplicate[\\s\\S]*${existing}`));
});

test("does not warn when no similar-worded open task exists", () => {
  runNew("bug", { project: "photon", title: "Totally unrelated topic", description: "Nothing in common here." });

  const originalError = console.error;
  const warnings: unknown[][] = [];
  console.error = (...args: unknown[]) => warnings.push(args);
  try {
    runNew("bug", {
      project: "photon",
      title: "Completely different subject matter",
      description: "Another unrelated area entirely.",
    });
  } finally {
    console.error = originalError;
  }

  expect(warnings).toEqual([]);
});

test("throws when --parent and --role epic are combined", () => {
  const epic = runNew("feature", {
    project: "photon",
    title: "Search overhaul",
    description: "Umbrella epic for the search rework.",
    role: "epic",
  });
  expect(() =>
    runNew("feature", {
      project: "photon",
      title: "Bad combo",
      description: "An epic cannot also have a parent.",
      role: "epic",
      parent: epic,
    })
  ).toThrow("--parent cannot be combined with --role epic");
});

// --- Phase 9: risk-tier policy defaults at creation -------------------------------------------

// The KEYSTONE zero-behavior-change test: the local CLI resolves a human principal, so `aiqa new`
// must write NO task_policy row at all and the task must resolve to LEGACY_POLICY.
test("phase 9: `aiqa new` with no --risk under the local human context writes NO task_policy row and resolves to LEGACY_POLICY", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "No policy row for human-created tasks." });
  expect(getDb().query("SELECT task_id FROM task_policy WHERE task_id=?").get(id)).toBeNull();
  expect(getTaskPolicy(id)).toEqual(LEGACY_POLICY);
});

test("phase 9: `aiqa new --risk regulated` STILL writes no policy row, because the creating principal is human", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Human creation stays legacy.", risk: "regulated" });
  expect(getDb().query("SELECT task_id FROM task_policy WHERE task_id=?").get(id)).toBeNull();
});

function agentCtx(): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId: null,
    actor: "agent-a",
    principalType: "agent",
    scopes: [],
    zones: ["local"],
  };
}

function creationFields(risk: string): Omit<TaskData, "id"> {
  const at = "2026-01-01T00:00:00.000Z";
  return {
    type: "bug", project: "photon", status: "backlog", risk, priority: 100, repo: "", branch: "",
    commit: "", pr: "", linear_id: "", github_issue: "", regression_required: "false",
    created_at: at, updated_at: at, parent_id: null, role: "task",
  } as Omit<TaskData, "id">;
}

test("phase 9: createTask with an AGENT-typed ctx and risk high writes a row matching defaultPolicyForRisk('high')", () => {
  const id = createTask(creationFields("high"), "# T\n", {}, agentCtx());
  expect(getTaskPolicy(id)).toEqual(defaultPolicyForRisk("high"));
});

test("phase 9: createTask with an AGENT-typed ctx and risk low DOES write a row (low != LEGACY_POLICY)", () => {
  const id = createTask(creationFields("low"), "# T\n", {}, agentCtx());
  expect(getDb().query("SELECT task_id FROM task_policy WHERE task_id=?").get(id)).not.toBeNull();
  expect(getTaskPolicy(id)).toEqual(defaultPolicyForRisk("low"));
});

test("phase 9: createTask with an AGENT-typed ctx and risk regulated turns on all seven flags", () => {
  const id = createTask(creationFields("regulated"), "# T\n", {}, agentCtx());
  const policy = getTaskPolicy(id);
  for (const key of POLICY_KEYS) expect(policy[key]).toBe(true);
});

test("phase 9: migrateFromMarkdown and importFromMarkdown create no task_policy rows (an imported legacy task IS a legacy task)", () => {
  const data = {
    id: "QA-0001", type: "bug", project: "p", status: "backlog", risk: "regulated", priority: "100",
    repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: "false", created_at: "2026-01-01T00:00:00.000Z", updated_at: "2026-01-01T00:00:00.000Z",
  };
  fs.writeFileSync(path.join(tmpHome, "tasks", "QA-0001.md"), serializeFrontmatter(data, "# QA-0001\n"));

  expect(migrateFromMarkdown({}).tasks).toBe(1);
  expect(getDb().query("SELECT task_id FROM task_policy").all().length).toBe(0);

  importFromMarkdown("QA-0001");
  expect(getDb().query("SELECT task_id FROM task_policy").all().length).toBe(0);
  expect(getTaskPolicy("QA-0001")).toEqual(LEGACY_POLICY);
});

// --- Phase 10 (commit 4): --zone, tasks.zone made writable ------------------------------------

test("--zone team-a persists zone='team-a' in the DB row, and the markdown projection has NO zone: field", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Zoned task",
    description: "Created directly into the team-a zone.",
    zone: "team-a",
  });
  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("team-a");

  const raw = fs.readFileSync(taskFilePath(id), "utf-8");
  expect(raw).not.toContain("zone:");
});

test("`aiqa new` with no --zone still lands zone='local'", () => {
  const id = runNew("bug", { project: "photon", title: "Unzoned task", description: "No --zone given." });
  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("local");
});

test("--zone bogus throws naming the legal set", () => {
  expect(() =>
    runNew("bug", {
      project: "photon",
      title: "Bad zone",
      description: "Rejects an unrecognized zone slug.",
      zone: "bogus",
    })
  ).toThrow(/--zone must be one of:/);
});

test("an importFromMarkdown round-trip cannot change a task's zone (zone is not part of the projection)", () => {
  const id = runNew("bug", {
    project: "photon",
    title: "Zone-guarded task",
    description: "zone must survive a hand-edited projection unchanged.",
    zone: "team-a",
  });

  // Hand-edit the projection to ADD a zone: field -- something the real projection format never
  // emits, simulating an operator/attacker trying to smuggle a zone change through `aiqa import`.
  const filePath = taskFilePath(id);
  const originalRaw = fs.readFileSync(filePath, "utf-8");
  const injectedRaw = originalRaw.replace(/^---\n/, "---\nzone: finance\n");
  fs.writeFileSync(filePath, injectedRaw);

  importFromMarkdown(id);

  const row = getDb().query("SELECT zone FROM tasks WHERE id=?").get(id) as { zone: string };
  expect(row.zone).toBe("team-a");
});

test("--criteria with ';' seeds one unchecked acceptance criterion per item (PC-0663)", () => {
  const id = runNew("bug", { project: "photon", title: "Bug", description: "Seeded criteria.", criteria: "first thing; second thing;" });
  const body = fs.readFileSync(taskFilePath(id), "utf8");
  expect(body).toContain("- [ ] first thing");
  expect(body).toContain("- [ ] second thing");
  expect(body.match(/- \[ \] /g)?.length).toBe(2);
});

test("--criteria rejects markdown injection per item and a valueless flag", () => {
  expect(() => runNew("bug", { project: "p", title: "t", description: "d", criteria: "ok;## Heading" })).toThrow();
  expect(() => runNew("bug", { project: "p", title: "t", description: "d", criteria: true })).toThrow(/--criteria requires a value/);
});
