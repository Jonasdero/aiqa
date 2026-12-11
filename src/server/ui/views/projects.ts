import type { StatsData } from "../api";
import { escapeHtml } from "../util";

// Statuses that DON'T count toward a project's "open" tally — a task here is finished/closed.
const CLOSED_STATUSES = new Set(["done", "archived"]);

type ProjectRow = { project: string; total: number; open: number; done: number; attention: number };

// Every project with ANY attention item used to get the same red-tinted row, so with 15/15 live
// projects at attention > 0 the whole page read as one unbroken wall of red -- red stopped meaning
// anything. Reserve it for a project that actually needs to be picked first; smaller counts still
// show their own "N need attention" chip (magnitude), just without the alarm treatment.
export const ATTENTION_ALERT_THRESHOLD = 3;

// Folds the per-project/per-status cross-tab (byProjectStatus) plus the per-project attention counts
// (attention) that computeStats already produces into one row per project, sorted attention-desc then
// name so the projects that need action float to the top. Pure — no DOM, no fetch — so it's unit
// testable and reused by renderProjects below.
export function projectRows(stats: StatsData): ProjectRow[] {
  const attentionMap = new Map(stats.attention);
  return stats.byProjectStatus
    .map(([project, counts]): ProjectRow => {
      const total = counts.reduce((n, [, c]) => n + c, 0);
      const done = counts.find(([s]) => s === "done")?.[1] ?? 0;
      const open = counts.reduce((n, [s, c]) => (CLOSED_STATUSES.has(s) ? n : n + c), 0);
      return { project, total, open, done, attention: attentionMap.get(project) ?? 0 };
    })
    .sort((a, b) => b.attention - a.attention || a.project.localeCompare(b.project));
}

export function renderProjects(stats: StatsData | null): string {
  if (!stats) return `<div class="projects-view"><h1 class="view-title">Projects</h1><div class="empty-state">Loading…</div></div>`;
  const rows = projectRows(stats);
  if (rows.length === 0) {
    return `<div class="projects-view"><h1 class="view-title">Projects</h1><div class="stat-section"><p class="muted">No projects yet.</p></div></div>`;
  }
  const cards = rows
    .map(
      (r) => `<div class="project-row${r.attention >= ATTENTION_ALERT_THRESHOLD ? " has-attention" : ""}">
        <div class="project-row-main">
          <span class="project-name">${escapeHtml(r.project)}</span>
          <div class="project-stats">
            <span class="project-stat" title="Total tasks">${r.total} total</span>
            <span class="project-stat" title="Open tasks">${r.open} open</span>
            <span class="project-stat" title="Done tasks">${r.done} done</span>
            ${r.attention > 0 ? `<span class="project-stat project-attention">${r.attention} need attention</span>` : ""}
          </div>
        </div>
        <button class="btn danger" data-action="delete-project" data-project="${escapeHtml(r.project)}">Delete</button>
      </div>`
    )
    .join("");
  return `<div class="projects-view"><h1 class="view-title">Projects</h1><div class="stat-section"><div class="project-list">${cards}</div></div></div>`;
}
