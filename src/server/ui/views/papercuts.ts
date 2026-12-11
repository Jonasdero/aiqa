import type { Papercut } from "../../../core/papercut";
import { PAPERCUT_CATEGORIES, PAPERCUT_STALE_DAYS, PAPERCUT_STATUSES, papercutAgeDays } from "../../../core/papercut";
import { escapeHtml } from "../util";

export type PapercutFilters = { status: string; project: string; category: string; minAgeDays: number; search: string };
export const DEFAULT_PAPERCUT_FILTERS: PapercutFilters = { status: "open", project: "", category: "", minAgeDays: 0, search: "" };
const AGE_OPTIONS: [number, string][] = [[0, "Any age"], [7, "> 7 d"], [14, "> 14 d"], [30, "> 30 d"]];

type Group = { project: string; items: Papercut[]; stale: number };

// Pure: applies the client-side filters (category, age, text on message + id), then groups by
// project. Items are oldest first inside a group; groups with the most stale items come first.
export function papercutGroups(list: Papercut[], f: PapercutFilters, now: Date): Group[] {
  const q = f.search.trim().toLowerCase();
  const byProject = new Map<string, Papercut[]>();
  for (const p of list) {
    if (f.project && p.project !== f.project) continue;
    if (f.category && p.category !== f.category) continue;
    if (f.minAgeDays > 0 && papercutAgeDays(p, now) <= f.minAgeDays) continue;
    if (q && !p.message.toLowerCase().includes(q) && !p.id.toLowerCase().includes(q)) continue;
    byProject.set(p.project, [...(byProject.get(p.project) ?? []), p]);
  }
  return [...byProject.entries()]
    .map(([project, items]): Group => ({
      project,
      items: items.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      stale: items.filter((p) => papercutAgeDays(p, now) > PAPERCUT_STALE_DAYS).length,
    }))
    .sort((a, b) => b.stale - a.stale || a.project.localeCompare(b.project));
}

function options(values: readonly string[], selected: string, allLabel?: string): string {
  const all = allLabel === undefined ? "" : `<option value="">${allLabel}</option>`;
  return all + values.map((v) => `<option value="${escapeHtml(v)}"${v === selected ? " selected" : ""}>${escapeHtml(v)}</option>`).join("");
}

function rowHtml(p: Papercut, now: Date, expanded: boolean): string {
  const age = papercutAgeDays(p, now);
  const id = escapeHtml(p.id);
  const actions =
    p.status === "open"
      ? `<button class="btn pc-btn" data-action="pc-resolve" data-id="${id}">Resolve</button>
         <button class="btn pc-btn" data-action="pc-ignore" data-id="${id}">Ignore</button>
         <button class="btn pc-btn" data-action="pc-promote" data-id="${id}" data-type="bug">Bug</button>
         <button class="btn pc-btn" data-action="pc-promote" data-id="${id}" data-type="feature">Feature</button>`
      : `<span class="pc-status">${escapeHtml(p.status)}</span>`;
  return `<div class="pc-row${expanded ? " expanded" : ""}">
      <div class="pc-line">
        <span class="pc-id mono">${id}</span>
        <span class="pill">${escapeHtml(p.category)}</span>
        <span class="pc-age${age > PAPERCUT_STALE_DAYS ? " stale" : ""}" title="created ${escapeHtml(p.createdAt)}">${age}d</span>
        <span class="pc-count">${p.occurrences > 1 ? `x${p.occurrences}` : ""}</span>
        <span class="pc-message" data-action="pc-toggle" data-id="${id}" title="${escapeHtml(p.message)}" role="button" tabindex="0" aria-expanded="${expanded}">${escapeHtml(p.message)}</span>
        <span class="pc-actions">${actions}</span>
      </div>
      ${expanded ? `<div class="pc-detail">${escapeHtml(p.message)}${p.suspectedCause ? `<div class="pc-cause">Suspected cause: ${escapeHtml(p.suspectedCause)}</div>` : ""}</div>` : ""}
    </div>`;
}

export function renderPapercuts(list: Papercut[] | null, f: PapercutFilters, now: Date = new Date(), expanded: ReadonlySet<string> = new Set()): string {
  if (!list) return `<div class="pc-view"><h1 class="view-title">Papercuts</h1><div class="empty-state">Loading…</div></div>`;
  const stale = list.filter((p) => papercutAgeDays(p, now) > PAPERCUT_STALE_DAYS).length;
  const groups = papercutGroups(list, f, now);
  const shown = groups.reduce((n, g) => n + g.items.length, 0);
  const summary = `${list.length} ${escapeHtml(f.status)} · ${stale} stale (> ${PAPERCUT_STALE_DAYS} d)${shown !== list.length ? ` · ${shown} shown` : ""}`;
  const counts = new Map<string, number>();
  for (const p of list) counts.set(p.project, (counts.get(p.project) ?? 0) + 1);
  const projectSelect = `<option value="">All projects</option>` + [...counts.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([name, n]) => `<option value="${escapeHtml(name)}"${name === f.project ? " selected" : ""}>${escapeHtml(name)} (${n})</option>`).join("");
  const ageSelect = AGE_OPTIONS.map(([d, label]) => `<option value="${d}"${d === f.minAgeDays ? " selected" : ""}>${label}</option>`).join("");
  const body = groups.length === 0
    ? `<div class="empty-state">No ${escapeHtml(f.status)} papercuts match these filters.</div>`
    : groups
        .map((g) => `<section class="pc-group">
            <h3>${escapeHtml(g.project)} <span class="pc-group-count">${g.items.length}${g.stale ? ` · ${g.stale} stale` : ""}</span></h3>
            <div class="pc-rows">${g.items.map((p) => rowHtml(p, now, expanded.has(p.id))).join("")}</div>
          </section>`)
        .join("");
  return `<div class="pc-view">
      <h1 class="view-title">Papercuts</h1>
      <div class="pc-summary" role="status">${summary}</div>
      <div class="pc-filters">
        <select class="select" data-role="pc-status" title="Status">${options(PAPERCUT_STATUSES, f.status)}</select>
        <select class="select" data-role="pc-project" title="Project">${projectSelect}</select>
        <select class="select" data-role="pc-category" title="Category">${options(PAPERCUT_CATEGORIES, f.category, "All categories")}</select>
        <select class="select" data-role="pc-age" title="Age">${ageSelect}</select>
        <input class="search-input pc-search" data-role="pc-search" type="text" placeholder="Search message or id…" value="${escapeHtml(f.search)}" />
      </div>
      ${body}
    </div>`;
}
