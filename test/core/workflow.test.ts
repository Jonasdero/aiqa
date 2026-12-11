import { test, expect } from "bun:test";
import {
  PIPELINES,
  WORKFLOWS,
  UNIVERSAL_STATUSES,
  KIND_WORKFLOW,
  TASK_KINDS,
  pipelineFor,
  legalTargets,
  isLegalTransition,
  workflowFor,
  type Workflow,
} from "../../src/core/workflow";
import { STATUSES } from "../../src/core/status";

// Helper: materialize a workflow's edges as sorted "from->to" strings, using ONLY the module's
// public read API (legalTargets), never its internal generation code -- so these snapshots catch
// a regression in the generation algorithm itself, not just a self-consistent re-derivation of it.
function edgesOf(w: Workflow): string[] {
  const statuses = new Set<string>([...pipelineFor(w), ...UNIVERSAL_STATUSES]);
  const out: string[] = [];
  for (const from of statuses) {
    for (const to of legalTargets(w, from)) {
      out.push(`${from}->${to}`);
    }
  }
  return out.sort();
}

// 1. Hand-written 71-edge snapshot for `development`. Do NOT regenerate this list with the
// module's own edge-generation code -- it must be able to catch a bug in that code.
const DEVELOPMENT_EDGES = [
  "archived->backlog",
  "backlog->archived",
  "backlog->blocked",
  "backlog->done",
  "backlog->in_progress",
  "backlog->manual_test_failed",
  "backlog->needs_regression",
  "backlog->ready_for_ai",
  "backlog->ready_for_final_review",
  "backlog->ready_for_manual_test",
  "blocked->archived",
  "blocked->backlog",
  "blocked->in_progress",
  "blocked->ready_for_ai",
  "blocked->ready_for_manual_test",
  "done->archived",
  "done->backlog",
  "done->in_progress",
  "done->ready_for_ai",
  "done->ready_for_manual_test",
  "in_progress->archived",
  "in_progress->backlog",
  "in_progress->blocked",
  "in_progress->done",
  "in_progress->manual_test_failed",
  "in_progress->needs_regression",
  "in_progress->ready_for_ai",
  "in_progress->ready_for_final_review",
  "in_progress->ready_for_manual_test",
  "manual_test_failed->archived",
  "manual_test_failed->backlog",
  "manual_test_failed->blocked",
  "manual_test_failed->done",
  "manual_test_failed->in_progress",
  "manual_test_failed->needs_regression",
  "manual_test_failed->ready_for_ai",
  "manual_test_failed->ready_for_final_review",
  "manual_test_failed->ready_for_manual_test",
  "needs_regression->archived",
  "needs_regression->backlog",
  "needs_regression->blocked",
  "needs_regression->done",
  "needs_regression->in_progress",
  "needs_regression->ready_for_ai",
  "needs_regression->ready_for_final_review",
  "needs_regression->ready_for_manual_test",
  "ready_for_ai->archived",
  "ready_for_ai->backlog",
  "ready_for_ai->blocked",
  "ready_for_ai->done",
  "ready_for_ai->in_progress",
  "ready_for_ai->manual_test_failed",
  "ready_for_ai->needs_regression",
  "ready_for_ai->ready_for_final_review",
  "ready_for_ai->ready_for_manual_test",
  "ready_for_final_review->archived",
  "ready_for_final_review->backlog",
  "ready_for_final_review->blocked",
  "ready_for_final_review->done",
  "ready_for_final_review->in_progress",
  "ready_for_final_review->ready_for_ai",
  "ready_for_final_review->ready_for_manual_test",
  "ready_for_manual_test->archived",
  "ready_for_manual_test->backlog",
  "ready_for_manual_test->blocked",
  "ready_for_manual_test->done",
  "ready_for_manual_test->in_progress",
  "ready_for_manual_test->manual_test_failed",
  "ready_for_manual_test->needs_regression",
  "ready_for_manual_test->ready_for_ai",
  "ready_for_manual_test->ready_for_final_review",
];

// 2. Hand-written 33-edge snapshot shared by `general`/`communication`/`finance` (identical
// pipelines -> identical edge sets, asserted explicitly below).
const GENERAL_LIKE_EDGES = [
  "archived->backlog",
  "backlog->archived",
  "backlog->blocked",
  "backlog->done",
  "backlog->in_progress",
  "backlog->ready_for_ai",
  "backlog->ready_for_final_review",
  "blocked->archived",
  "blocked->backlog",
  "blocked->in_progress",
  "blocked->ready_for_ai",
  "done->archived",
  "done->backlog",
  "done->in_progress",
  "done->ready_for_ai",
  "in_progress->archived",
  "in_progress->backlog",
  "in_progress->blocked",
  "in_progress->done",
  "in_progress->ready_for_ai",
  "in_progress->ready_for_final_review",
  "ready_for_ai->archived",
  "ready_for_ai->backlog",
  "ready_for_ai->blocked",
  "ready_for_ai->done",
  "ready_for_ai->in_progress",
  "ready_for_ai->ready_for_final_review",
  "ready_for_final_review->archived",
  "ready_for_final_review->backlog",
  "ready_for_final_review->blocked",
  "ready_for_final_review->done",
  "ready_for_final_review->in_progress",
  "ready_for_final_review->ready_for_ai",
];

// Hand-written 58-edge snapshot for `operations`.
const OPERATIONS_EDGES = [
  "archived->backlog",
  "backlog->archived",
  "backlog->blocked",
  "backlog->done",
  "backlog->in_progress",
  "backlog->ready_for_ai",
  "backlog->ready_for_final_review",
  "backlog->rolled_back",
  "backlog->verifying",
  "blocked->archived",
  "blocked->backlog",
  "blocked->in_progress",
  "blocked->ready_for_ai",
  "blocked->verifying",
  "done->archived",
  "done->backlog",
  "done->in_progress",
  "done->ready_for_ai",
  "done->verifying",
  "in_progress->archived",
  "in_progress->backlog",
  "in_progress->blocked",
  "in_progress->done",
  "in_progress->ready_for_ai",
  "in_progress->ready_for_final_review",
  "in_progress->rolled_back",
  "in_progress->verifying",
  "ready_for_ai->archived",
  "ready_for_ai->backlog",
  "ready_for_ai->blocked",
  "ready_for_ai->done",
  "ready_for_ai->in_progress",
  "ready_for_ai->ready_for_final_review",
  "ready_for_ai->rolled_back",
  "ready_for_ai->verifying",
  "ready_for_final_review->archived",
  "ready_for_final_review->backlog",
  "ready_for_final_review->blocked",
  "ready_for_final_review->done",
  "ready_for_final_review->in_progress",
  "ready_for_final_review->ready_for_ai",
  "ready_for_final_review->verifying",
  "rolled_back->archived",
  "rolled_back->backlog",
  "rolled_back->blocked",
  "rolled_back->done",
  "rolled_back->in_progress",
  "rolled_back->ready_for_ai",
  "rolled_back->ready_for_final_review",
  "rolled_back->verifying",
  "verifying->archived",
  "verifying->backlog",
  "verifying->blocked",
  "verifying->done",
  "verifying->in_progress",
  "verifying->ready_for_ai",
  "verifying->ready_for_final_review",
  "verifying->rolled_back",
];

test("development workflow has exactly the 71 hand-written edges", () => {
  expect(DEVELOPMENT_EDGES.length).toBe(71);
  expect(edgesOf("development")).toEqual(DEVELOPMENT_EDGES);
});

test("general/communication/finance workflows have the identical 33-edge set", () => {
  expect(GENERAL_LIKE_EDGES.length).toBe(33);
  expect(edgesOf("general")).toEqual(GENERAL_LIKE_EDGES);
  expect(edgesOf("communication")).toEqual(GENERAL_LIKE_EDGES);
  expect(edgesOf("finance")).toEqual(GENERAL_LIKE_EDGES);
  // Explicit cross-check: general's edges equal communication's and finance's.
  expect(edgesOf("general")).toEqual(edgesOf("communication"));
  expect(edgesOf("general")).toEqual(edgesOf("finance"));
});

test("operations workflow has exactly the 58 hand-written edges", () => {
  expect(OPERATIONS_EDGES.length).toBe(58);
  expect(edgesOf("operations")).toEqual(OPERATIONS_EDGES);
});

test("STATUSES derives to the 12-status union, with today's 10 first in today's order", () => {
  expect(STATUSES).toEqual([
    "backlog",
    "ready_for_ai",
    "in_progress",
    "ready_for_manual_test",
    "manual_test_failed",
    "needs_regression",
    "ready_for_final_review",
    "done",
    "verifying",
    "rolled_back",
    "blocked",
    "archived",
  ]);
  // "First 10 elements in today's exact order" means today's original 10 statuses, in their
  // original relative order, with the two Phase-10 additions (verifying, rolled_back) filtered
  // out -- not a positional slice(0, 10), since ALL_STATUSES' generation order interleaves the
  // two new statuses (first introduced by the operations pipeline) BEFORE blocked/archived.
  const NEW_STATUSES = new Set(["verifying", "rolled_back"]);
  expect(STATUSES.filter((s) => !NEW_STATUSES.has(s))).toEqual([
    "backlog",
    "ready_for_ai",
    "in_progress",
    "ready_for_manual_test",
    "manual_test_failed",
    "needs_regression",
    "ready_for_final_review",
    "done",
    "blocked",
    "archived",
  ]);
});

// 4. Command-produced transitions -- fixed CLI command semantics, not workflow-generation output,
// so a small literal list here is appropriate (unlike the edge snapshots above).
const COMMAND_EDGES: Array<[string, string]> = [
  ["ready_for_manual_test", "needs_regression"], // aiqa pass (regression required)
  ["ready_for_manual_test", "ready_for_final_review"], // aiqa pass (no regression required)
  ["ready_for_manual_test", "manual_test_failed"], // aiqa fail
  ["ready_for_final_review", "done"], // aiqa done
  ["needs_regression", "ready_for_final_review"], // regression-promote
];

test("every command-produced edge is legal in every workflow whose pipeline contains both endpoints", () => {
  for (const [from, to] of COMMAND_EDGES) {
    for (const w of WORKFLOWS) {
      const pipeline = pipelineFor(w);
      if (pipeline.includes(from) && pipeline.includes(to)) {
        expect(isLegalTransition(w, from, to)).toBe(true);
      }
    }
  }
});

test("done is reachable from every status in every workflow", () => {
  for (const w of WORKFLOWS) {
    const statuses = [...pipelineFor(w), ...UNIVERSAL_STATUSES];
    for (const start of statuses) {
      const seen = new Set<string>([start]);
      const queue = [start];
      let reached = start === "done";
      while (queue.length > 0 && !reached) {
        const current = queue.shift() as string;
        for (const next of legalTargets(w, current)) {
          if (next === "done") {
            reached = true;
            break;
          }
          if (!seen.has(next)) {
            seen.add(next);
            queue.push(next);
          }
        }
      }
      expect(reached).toBe(true);
    }
  }
});

test("no workflow strands a status: every status has >=1 outgoing and (except backlog) >=1 incoming edge", () => {
  for (const w of WORKFLOWS) {
    const statuses = [...pipelineFor(w), ...UNIVERSAL_STATUSES];
    const incoming = new Set<string>();
    for (const from of statuses) {
      const targets = legalTargets(w, from);
      expect(targets.length).toBeGreaterThan(0);
      for (const to of targets) incoming.add(to);
    }
    for (const s of statuses) {
      if (s === "backlog") continue;
      expect(incoming.has(s)).toBe(true);
    }
  }
});

test("blocked is a legal target from every non-done pipeline status, and blocked's exits are exactly reentry ∪ {archived}", () => {
  const REENTRY_CANDIDATES = ["backlog", "ready_for_ai", "in_progress", "ready_for_manual_test", "verifying"];
  for (const w of WORKFLOWS) {
    const pipeline = pipelineFor(w);
    for (const s of pipeline) {
      if (s === "done") continue;
      expect(isLegalTransition(w, s, "blocked")).toBe(true);
    }
    const reentry = REENTRY_CANDIDATES.filter((r) => pipeline.includes(r));
    const expectedBlockedExits = [...reentry, "archived"].sort();
    expect([...legalTargets(w, "blocked")].sort()).toEqual(expectedBlockedExits);
  }
});

test("archived is a legal target from every pipeline status and from blocked, and archived's only exit is backlog", () => {
  for (const w of WORKFLOWS) {
    const pipeline = pipelineFor(w);
    for (const s of pipeline) {
      expect(isLegalTransition(w, s, "archived")).toBe(true);
    }
    expect(isLegalTransition(w, "blocked", "archived")).toBe(true);
    expect(legalTargets(w, "archived")).toEqual(["backlog"]);
  }
});

test("identity edges are legal everywhere and never materialized in the target set", () => {
  for (const w of WORKFLOWS) {
    const statuses = [...pipelineFor(w), ...UNIVERSAL_STATUSES];
    for (const s of statuses) {
      expect(isLegalTransition(w, s, s)).toBe(true);
      expect(legalTargets(w, s)).not.toContain(s);
    }
  }
});

test("cross-workflow transitions are rejected", () => {
  expect(isLegalTransition("general", "in_progress", "ready_for_manual_test")).toBe(false);
  expect(isLegalTransition("development", "in_progress", "verifying")).toBe(false);
  expect(legalTargets("general", "verifying")).toEqual([]);
});

test("workflowFor maps every kind correctly, and unknown kinds route to general", () => {
  for (const [kind, workflow] of Object.entries(KIND_WORKFLOW)) {
    expect(workflowFor(kind)).toBe(workflow);
  }
  expect(workflowFor("nonsense")).toBe("general");
  expect(workflowFor("")).toBe("general");
});

test("TASK_KINDS and PIPELINES declaration order are as specified", () => {
  expect(TASK_KINDS).toEqual([
    "bug",
    "feature",
    "regression",
    "research",
    "maintenance",
    "review",
    "decision",
    "personal",
    "communication",
    "finance",
    "operations",
  ]);
  expect(WORKFLOWS).toEqual(["development", "general", "communication", "finance", "operations"]);
  void PIPELINES; // referenced for the module-export contract, not re-asserted structurally here
});
