// Small shared DOM/formatting helpers used across the view renderers.

import { STATUSES } from "../../core/status";
import { parseBulletLines, parseChecklist, parseSections, type ChecklistItem } from "../../core/sections";
import { titleOf } from "../../core/title";
import type { TaskSummary } from "./api";
// Phase 10 workflow-awareness: legalTargets/workflowFor/MOVE_FORBIDDEN_TARGETS come from the
// zero-dependency workflow.ts (browser-bundle-safe, see its own header) so moveTargetStatuses can
// answer "what can THIS task legally move to" instead of "every non-done status that exists
// anywhere", which used to offer illegal/cross-workflow targets on every task's Move popover.
import { workflowFor, legalTargets, MOVE_FORBIDDEN_TARGETS } from "../../core/workflow";

export { STATUSES, titleOf, parseBulletLines, parseChecklist, parseSections, type ChecklistItem };

// Legal move targets for a task of `kind` currently sitting at `currentStatus`: its workflow's
// legal-transition targets from that status, minus the current status itself (moving to where
// you already are isn't a "move") and minus every status a dedicated command already owns the
// side effects of reaching (MOVE_FORBIDDEN_TARGETS -- done/manual_test_failed/needs_regression),
// since a plain move/drag-drop must never land a task on those directly.
export function moveTargetStatuses(kind: string, currentStatus: string): readonly string[] {
  const workflow = workflowFor(kind);
  return legalTargets(workflow, currentStatus).filter(
    (s) => s !== currentStatus && !(s in MOVE_FORBIDDEN_TARGETS)
  );
}

export function statusColorVar(status: string): string {
  return `var(--status-${status}, var(--fg-muted))`;
}

export function riskColorVar(risk: string): string {
  const key = risk.toLowerCase();
  if (key === "low") return "var(--risk-low)";
  if (key === "med" || key === "medium") return "var(--risk-med)";
  if (key === "high") return "var(--risk-high)";
  if (key === "regulated") return "var(--risk-regulated)";
  return "var(--fg-muted)";
}

// The task kind as a plain word ("Bug"). A kind this build does not know shows its own name.
export function typeLabel(type: string): string {
  return escapeHtml(type ? type[0].toUpperCase() + type.slice(1) : "");
}

// Only high and regulated risk get a word in a list row. Low and medium are the normal case.
export function riskLabel(risk: string): string {
  const key = risk.toLowerCase();
  return key === "high" ? "High risk" : key === "regulated" ? "Regulated" : "";
}

// One icon from the sprite in index.html. Decorative: the label next to it carries the meaning.
export function icon(name: string): string {
  return `<svg class="i" aria-hidden="true"><use href="#i-${name}"/></svg>`;
}

// The time since `iso`: short for a list row ("13 d"), long for a sentence ("13 days").
export function age(iso: string, nowMs: number = Date.now()): { short: string; long: string; days: number } {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return { short: "", long: "", days: 0 };
  const min = Math.floor(Math.max(0, nowMs - then) / 60_000);
  const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
  if (min < 1) return { short: "now", long: "just now", days: 0 };
  if (min < 60) return { short: `${min} min`, long: plural(min, "minute"), days: 0 };
  const hr = Math.floor(min / 60);
  if (hr < 24) return { short: `${hr} h`, long: plural(hr, "hour"), days: 0 };
  const days = Math.floor(hr / 24);
  return { short: `${days} d`, long: plural(days, "day"), days };
}

export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Beyond this many days, relative phrasing ("12 days ago") stops being useful — show an absolute
// date instead ("Jul 9" / "Jul 9, 2025" once it's not this year).
const RELATIVE_TIME_THRESHOLD_DAYS = 7;

// Pure — takes `nowMs` as a parameter (defaulting to Date.now()) so it stays testable without
// mocking the clock. Handles clock skew: a timestamp that parses to a time after `nowMs` (e.g. the
// server and browser clocks disagree slightly) is clamped to "just now" rather than producing a
// negative/nonsensical duration.
export function formatRelativeTime(iso: string, nowMs: number = Date.now()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return iso;
  const diffMs = Math.max(0, nowMs - then);
  const sec = Math.floor(diffMs / 1000);
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} minute${min === 1 ? "" : "s"} ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} hour${hr === 1 ? "" : "s"} ago`;
  const day = Math.floor(hr / 24);
  if (day < RELATIVE_TIME_THRESHOLD_DAYS) return `${day} day${day === 1 ? "" : "s"} ago`;
  const d = new Date(then);
  const sameYear = d.getFullYear() === new Date(nowMs).getFullYear();
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: sameYear ? undefined : "numeric" });
}

// Renders a human-friendly relative time with the exact original ISO timestamp preserved on hover
// via `title` — never lose the precise value, just don't lead with it.
export function relativeTimeHtml(iso: string, className = "mono"): string {
  if (!iso) return "";
  return `<span class="${className}" title="${escapeHtml(iso)}">${escapeHtml(formatRelativeTime(iso))}</span>`;
}

// Human-readable label for every status a Task can be in (src/core/workflow.ts PIPELINES +
// UNIVERSAL_STATUSES). SCREAMING_SNAKE_CASE (the old `status.toUpperCase()`) was both the widest
// possible rendering of a status -- forcing the board's column width floor -- and inconsistent with
// the stats page, which rendered the same statuses lowercase with underscores. One map, used by
// every renderer (board columns, epic board, move popover, detail meta row, stats table), so a
// status only ever reads one way.
const STATUS_LABELS: Record<string, string> = {
  backlog: "Backlog",
  ready_for_ai: "Ready for AI",
  in_progress: "In progress",
  ready_for_manual_test: "Ready for manual test",
  manual_test_failed: "Manual test failed",
  needs_regression: "Needs regression",
  ready_for_final_review: "Ready for final review",
  verifying: "Verifying",
  rolled_back: "Rolled back",
  done: "Done",
  blocked: "Blocked",
  archived: "Archived",
};

// A status this build has never heard of (a hand-edited projection, or a newer workflow) falls
// back to a titleized rendering of its own name rather than a hand-maintained map going stale.
export function statusLabel(status: string): string {
  const known = STATUS_LABELS[status];
  if (known) return known;
  const words = status.split("_").filter(Boolean);
  return words.map((w, i) => (i === 0 ? w[0].toUpperCase() + w.slice(1) : w)).join(" ");
}

// Small progress badge/bar for a role=epic card — done/total child count plus a filled bar. Renders
// nothing when the epic has no children yet (childProgress null or total 0) rather than a hollow
// "0/0" bar that would read as broken.
export function epicProgressHtml(progress: { done: number; total: number } | null): string {
  if (!progress || progress.total <= 0) return "";
  const pct = Math.round((progress.done / progress.total) * 100);
  return `
      <div class="card-epic-progress" title="${progress.done} of ${progress.total} subtasks done">
        <span class="card-epic-progress-bar"><span class="card-epic-progress-fill" style="width:${pct}%"></span></span>
        <span class="card-epic-progress-label">${progress.done}/${progress.total}</span>
      </div>`;
}

// Small chip linking a subtask card back to its epic parent — clicking it opens the parent task in
// the drawer (wired via data-action="open-task" on this element, same action as the card itself,
// with stopPropagation left to the click handler in main.ts so it doesn't also trigger the card's
// own open-task for its own id).
export function parentChipHtml(parentId: string | null): string {
  if (!parentId) return "";
  return `<span class="card-parent-chip mono" data-action="open-task" data-id="${escapeHtml(parentId)}" title="open parent ${escapeHtml(parentId)}">in ${escapeHtml(parentId)}</span>`;
}

// The one task card renderer, shared by the board (draggable, selection-highlighted) and search
// results (plain, no drag) views — the two previously carried nearly byte-identical copies that
// differed only in `selected`/`draggable`.
//
// Status used to be encoded ONLY as a `border-left: 3px solid` stripe -- a decorative pattern the
// repo bans, and on the board a redundant one (the column + its header dot already say the status)
// but on search results (no column context) it was the card's ONLY status signal. Replaced with a
// small `card-status-dot` that's always present, plus an optional `statusChip` (a real text label)
// for contexts like search that have no other way to say "this one's blocked".
// `tabbable` is deliberately distinct from `selected`: `selected` is a visual highlight (the
// h/j/k/l cursor), `tabbable` decides whether this ONE card is in the page's Tab order at all
// (tabindex="0") or reachable only by arrow-key nav (tabindex="-1"). On the flat board they
// resolve from the same boardSelected today (see resolveTabbablePosition in views/board.ts), but
// callers with no roving-selection concept (search results, the epic swimlane board) can pass one
// without the other, so the two must never collapse into a single flag here.
export function cardHtml(
  t: TaskSummary,
  opts: { selected?: boolean; draggable?: boolean; statusChip?: boolean; tabbable?: boolean } = {}
): string {
  const { selected = false, draggable = false, statusChip = false, tabbable = false } = opts;
  return `
    <div class="card${selected ? " card--selected" : ""}"
         data-action="open-task" data-id="${escapeHtml(t.id)}"${draggable ? ` draggable="true"` : ""} tabindex="${tabbable ? "0" : "-1"}" role="button">
      <div class="card-row1">
        <span class="card-status-dot" style="background:${statusColorVar(t.status)}" title="status: ${escapeHtml(statusLabel(t.status))}"></span>
        <span class="card-id mono">${escapeHtml(t.id)}</span>
        <span class="card-risk-dot" style="background:${riskColorVar(t.risk)}" title="risk: ${escapeHtml(t.risk)}"></span>
        <span class="card-priority">${t.priority}</span>
      </div>
      <div class="card-title">${escapeHtml(t.title)}</div>
      <div class="card-row3">
        <span class="pill">${escapeHtml(t.project)}</span>
        <span class="card-type">${typeLabel(t.type)}</span>
        ${statusChip ? `<span class="card-status-chip" style="color:${statusColorVar(t.status)}">${escapeHtml(statusLabel(t.status))}</span>` : ""}
        ${parentChipHtml(t.parent_id)}
      </div>
      ${t.role === "epic" ? epicProgressHtml(t.childProgress) : ""}
    </div>`;
}

