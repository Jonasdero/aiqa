import type { StatsData } from "../api";
import { escapeHtml, statusColorVar, statusLabel, STATUSES } from "../util";

const PROJECT_PALETTE = ["#8b93ff", "#22d3ee", "#f59e0b", "#22c55e", "#a78bfa", "#ef4444", "#fb923c", "#3b82f6"];

// A task is "open" for the Open-tasks tile / matrix framing if it hasn't reached a terminal status.
const CLOSED_STATUSES = new Set(["done", "archived"]);

function barRows(
  rows: [string, number][],
  colorOf: (key: string, i: number) => string,
  labelOf: (key: string) => string = (key) => key
): string {
  const max = Math.max(1, ...rows.map(([, c]) => c));
  return rows
    .map(([key, count], i) => {
      const pct = Math.round((count / max) * 100);
      return `<div class="bar-row">
        <span class="dot" style="background:${colorOf(key, i)}"></span>
        <span class="bar-label">${escapeHtml(labelOf(key))}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${pct}%;background:${colorOf(key, i)}"></span></span>
        <span class="bar-count">${count}</span>
      </div>`;
    })
    .join("");
}

// "Which project needs my attention?" — one warning-tinted row per project, biggest first. Every
// row used to be the same fixed width regardless of count (18 vs. 1 rendered identically) -- add
// the same bar-track/bar-fill magnitude encoding barRows already uses for "By status"/"By project".
function attentionSection(attention: [string, number][]): string {
  if (!attention.length) {
    return `<p class="stat-attention-clear">Nothing needs attention.</p>`;
  }
  const max = Math.max(1, ...attention.map(([, c]) => c));
  const rows = attention
    .map(([project, count]) => {
      const pct = Math.round((count / max) * 100);
      return `<div class="attention-row">
        <span class="attention-project">${escapeHtml(project)}</span>
        <span class="bar-track"><span class="bar-fill" style="width:${pct}%"></span></span>
        <span class="attention-count">${count}</span>
      </div>`;
    })
    .join("");
  return `<div class="attention-list">${rows}</div>`;
}

// Open work as a project × state matrix. Columns are the statuses that actually appear, in
// canonical order; each cell is tinted by its status color so hotspots read at a glance.
function projectStatusMatrix(byProjectStatus: [string, [string, number][]][]): string {
  if (!byProjectStatus.length) return `<p class="muted">No tasks yet.</p>`;
  const present = new Set<string>();
  for (const [, counts] of byProjectStatus) for (const [status] of counts) present.add(status);
  const cols = STATUSES.filter((s) => present.has(s));

  const head = `<tr><th class="matrix-corner">Project</th>${cols
    .map((s) => `<th class="matrix-col" style="--cell:${statusColorVar(s)}">${escapeHtml(statusLabel(s))}</th>`)
    .join("")}</tr>`;

  const body = byProjectStatus
    .map(([project, counts]) => {
      const lookup = new Map(counts);
      const cells = cols
        .map((s) => {
          const c = lookup.get(s) ?? 0;
          if (!c) return `<td class="matrix-cell matrix-empty">·</td>`;
          return `<td class="matrix-cell" style="--cell:${statusColorVar(s)}">${c}</td>`;
        })
        .join("");
      return `<tr><th class="matrix-row-head">${escapeHtml(project)}</th>${cells}</tr>`;
    })
    .join("");

  return `<div class="matrix-scroll"><table class="matrix"><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
}

export function renderStats(stats: StatsData | null): string {
  if (!stats) return `<div class="stats-view"><h1 class="view-title">Stats</h1><div class="empty-state">Loading…</div></div>`;
  const openTasks = stats.byStatus.reduce((n, [s, c]) => (CLOSED_STATUSES.has(s) ? n : n + c), 0);
  // Demotes the old three hero .stat-tile cards (28px numbers over ~170px of vertical space) to a
  // single inline line -- the numbers are still front and center, they just no longer push the
  // heatmap (the actually-actionable content) below the fold.
  const summary = `<div class="stat-summary"><b>${stats.total}</b> total &middot; <b>${openTasks}</b> open &middot; <b>${stats.regressions}</b> regressions</div>`;
  return `
    <div class="stats-view">
      <div class="stats-narrow">
        <h1 class="view-title">Stats</h1>
        ${summary}
      </div>
      <div class="stat-section stat-section--matrix">
        <h3>Open by project &amp; state</h3>
        ${projectStatusMatrix(stats.byProjectStatus)}
      </div>
      <div class="stats-narrow">
        <div class="stat-section">
          <h3>Needs attention</h3>
          ${attentionSection(stats.attention)}
        </div>
        <div class="stat-section">
          <h3>By status</h3>
          ${stats.byStatus.length ? barRows(stats.byStatus, (s) => statusColorVar(s), statusLabel) : `<p class="muted">No tasks yet.</p>`}
        </div>
        <div class="stat-section">
          <h3>By project</h3>
          ${stats.byProject.length ? barRows(stats.byProject, (_p, i) => PROJECT_PALETTE[i % PROJECT_PALETTE.length]) : `<p class="muted">No tasks yet.</p>`}
        </div>
      </div>
    </div>`;
}
