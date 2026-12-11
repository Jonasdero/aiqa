import { ALL_STATUSES } from "./workflow";

// Phase 10: STATUSES is now the union of every per-kind workflow's pipeline plus the universal
// statuses (src/core/workflow.ts), not a hand-maintained list. Deriving it here (rather than
// re-listing the same 12 strings) means adding a status to a workflow's pipeline automatically
// flows through to every caller of STATUSES/isValidStatus/Status without a second edit.
export const STATUSES = ALL_STATUSES as readonly [string, ...string[]];

// Open statuses that mean a project needs a human to look now:
// manual_test_failed = broken, blocked = stuck, ready_for_manual_test = waiting on the human,
// rolled_back = an operations change was reverted -- that reversal itself needs a human to look at
// (why did it fail, does the task need rework) so it belongs alongside the other "stuck" states.
// `verifying` is deliberately NOT included: it's an automated/awaited-outcome state (we're
// mid-check on whether an operations change worked), not a stuck one -- nothing needs a human yet.
export const ATTENTION_STATUSES = ["manual_test_failed", "blocked", "ready_for_manual_test", "rolled_back"] as const;

export type Status = (typeof ALL_STATUSES)[number];

export function isValidStatus(s: string): s is Status {
  return (STATUSES as readonly string[]).includes(s);
}

// "Closed" work — reached a terminal state and should no longer occupy the agent-facing read
// surfaces (list/search/board). Explicit opt-ins (--all, --status done, or an explicit status via
// the MCP search tool) can still surface closed tasks; the defaults just get out of the way.
export const CLOSED_STATUSES = ["done", "archived"] as const;

export function isClosedStatus(s: string): boolean {
  return (CLOSED_STATUSES as readonly string[]).includes(s);
}
