import type { TaskSummary } from "../api";
import { cardHtml, escapeHtml } from "../util";

const SEARCH_HINT = "Search tasks by title, body, or project…";

// Wraps every case-insensitive occurrence of `term` in `text` with <mark>, escaping everything
// else -- so the match itself is never double-escaped and everything around it still is.
function highlightMatch(text: string, term: string): string {
  if (!term) return escapeHtml(text);
  const lower = text.toLowerCase();
  const needle = term.toLowerCase();
  let out = "";
  let i = 0;
  let idx: number;
  while ((idx = lower.indexOf(needle, i)) !== -1) {
    out += escapeHtml(text.slice(i, idx));
    out += `<mark>${escapeHtml(text.slice(idx, idx + needle.length))}</mark>`;
    i = idx + needle.length;
  }
  out += escapeHtml(text.slice(i));
  return out;
}

// A card variant for search results: the board's column/header context (which is what tells a
// board card its status) doesn't exist here, so cardHtml's optional status chip fills that gap,
// and the title gets its matched span highlighted since a plain title-only card otherwise gives no
// clue WHERE in a 102-result list an operator's search term actually hit.
function searchCardHtml(t: TaskSummary, term: string): string {
  // Search has no roving-selection concept (Task A's tabindex scheme is board-only) -- every result
  // stays individually tabbable here, same as before cardHtml defaulted tabindex off.
  const withChip = cardHtml(t, { statusChip: true, tabbable: true });
  return withChip.replace(
    `<div class="card-title">${escapeHtml(t.title)}</div>`,
    `<div class="card-title">${highlightMatch(t.title, term)}</div>`
  );
}

export function renderSearch(term: string, results: TaskSummary[] | null): string {
  const trimmed = term.trim();
  const body =
    results === null
      ? ""
      : trimmed === ""
        ? `<div class="empty-state">${escapeHtml(SEARCH_HINT)}</div>`
        : results.length === 0
          ? `<div class="empty-state">No results for "${escapeHtml(term)}".</div>`
          : `<div class="search-result-count">${results.length} result${results.length === 1 ? "" : "s"}</div>
      <div class="search-results">${results.map((t) => searchCardHtml(t, trimmed)).join("")}</div>`;
  return `
    <div class="search-view">
      <h1 class="view-title">Search</h1>
      <div class="search-input-row">
        <input class="search-input" data-role="search-input" type="text" placeholder="${escapeHtml(SEARCH_HINT)}" value="${escapeHtml(term)}" autofocus />
      </div>
      ${body}
    </div>`;
}
