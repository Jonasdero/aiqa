import type { LedgerEvent, TaskSummary } from "../api";
import { escapeHtml, icon, statusLabel } from "../util";

// What changed: the ledger's events as sentences, newest first. The ledger does not record who
// made a local change, so a line never names an actor.

export type ActivityFilter = "all" | "you" | "comments" | "new";
export const ACTIVITY_FILTERS: [ActivityFilter, string][] = [["all", "All"], ["you", "Needs you"], ["comments", "Comments"], ["new", "New tasks"]];

export type ActivityItem = {
  // The newest event of the item. An item is new when this id is above the last-visit marker.
  eventId: number;
  at: string;
  tone: "you" | "ok" | "bad" | "plain";
  icon: string;
  category: "you" | "comments" | "new" | "other";
  // Escaped HTML.
  what: string;
  quote: string;
  project: string;
  taskId: string | null;
};

// The last event the user saw, and when they saw it.
export type SeenMarker = { id: number; at: string };

export function parseSeenMarker(raw: string | null): SeenMarker | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Partial<SeenMarker> | null;
    return o && Number.isSafeInteger(o.id) && typeof o.at === "string" ? { id: o.id!, at: o.at } : null;
  } catch {
    return null;
  }
}

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");
const tag = (tone: string, label: string): string => `<span class="tag ${tone}">${escapeHtml(label)}</span>`;

// Turns events (newest first) into feed items. Events that say nothing to a person (checkbox
// ticks, agent attempts, duplicate reviews) are left out. With a project filter, an event whose
// task is not on the filtered board is left out too.
export function activityItems(events: LedgerEvent[], tasks: TaskSummary[], projectFilter: string): ActivityItem[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const items: ActivityItem[] = [];
  const runs = new Map<ActivityItem, string[]>();
  for (const e of events) {
    if (!e.taskId) continue;
    const task = byId.get(e.taskId);
    const project = task?.project ?? text(e.detail.project);
    if (projectFilter && project !== projectFilter) continue;
    const title = task?.title ?? e.taskId;
    const subject = `<button class="ev-task" data-action="open-task" data-id="${escapeHtml(e.taskId)}"><b>${escapeHtml(title)}</b></button> <span class="id mono">${escapeHtml(e.taskId)}</span>`;
    const base = { eventId: e.id, at: e.at, project, taskId: e.taskId, quote: "" };
    switch (e.command) {
      case "move": {
        const to = text(e.detail.to);
        if (to === "ready_for_manual_test") items.push({ ...base, tone: "you", icon: "arrow", category: "you", what: `${subject} is ${tag("you", "ready for your test")}` });
        else if (to === "ready_for_final_review") items.push({ ...base, tone: "you", icon: "arrow", category: "you", what: `${subject} is ${tag("you", "ready for your review")}` });
        else if (to === "blocked") items.push({ ...base, tone: "bad", icon: "cut", category: "you", what: `${subject} is ${tag("bad", "blocked")}` });
        else if (to === "in_progress") items.push({ ...base, tone: "plain", icon: "arrow", category: "other", what: `Work started on ${subject}` });
        else if (to === "ready_for_ai") items.push({ ...base, tone: "plain", icon: "arrow", category: "other", what: `${subject} was sent to AI` });
        else if (to) items.push({ ...base, tone: "plain", icon: "arrow", category: "other", what: `${subject} moved to ${escapeHtml(statusLabel(to))}` });
        break;
      }
      case "pass":
        items.push({ ...base, tone: "ok", icon: "check", category: "other", quote: text(e.detail.note), what: `${subject} ${tag("ok", "passed")} the manual test` });
        break;
      case "fail":
        items.push({ ...base, tone: "bad", icon: "x", category: "other", quote: text(e.detail.note), what: `${subject} ${tag("bad", "failed")} the manual test and went back to the agent` });
        break;
      case "done":
        items.push({ ...base, tone: "ok", icon: "check", category: "other", what: `${subject} is ${tag("ok", "done")}` });
        break;
      case "comment":
        items.push({ ...base, tone: "plain", icon: "msg", category: "comments", what: `New comment on ${subject}` });
        break;
      case "new": {
        // Tasks created one after the other in one project read as one line.
        const last = items[items.length - 1];
        const run = last && runs.get(last);
        if (run && project && last.project === project) run.push(title);
        else {
          const item: ActivityItem = { ...base, tone: "plain", icon: "plus", category: "new", what: `New task ${subject}` };
          runs.set(item, [title]);
          items.push(item);
        }
        break;
      }
    }
  }
  for (const [item, titles] of runs) {
    if (titles.length === 1) continue;
    item.what = `${titles.length} new tasks in <b>${escapeHtml(item.project)}</b>`;
    item.quote = titles.join(" · ");
    item.taskId = null;
  }
  return items;
}

const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;

function dayHeading(d: Date, now: Date): string {
  const long = d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" });
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const name = dayKey(d) === dayKey(now) ? "Today" : dayKey(d) === dayKey(yesterday) ? "Yesterday" : "";
  return name ? `${name} <span>${long}</span>` : long;
}

const clock = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

export function renderActivity(o: {
  // null while the first load runs.
  items: ActivityItem[] | null;
  filter: ActivityFilter;
  seen: SeenMarker | null;
  now: Date;
}): string {
  const chips = ACTIVITY_FILTERS.map(
    ([value, label]) => `<button class="chip" data-action="activity-filter" data-filter="${value}" aria-pressed="${value === o.filter}">${label}</button>`
  ).join("");
  const head = `<div class="feed-head"><h1>Activity</h1><div class="chips" role="group" aria-label="Filter">${chips}</div></div>`;
  const wrap = (body: string) => `<section class="feed" data-scroll="feed" aria-label="Activity"><div class="feed-in">${head}${body}</div></section>`;
  if (!o.items) return wrap(`<p class="queue-empty" aria-busy="true">Loading…</p>`);
  const shown = o.items.filter((i) => o.filter === "all" || i.category === o.filter);
  if (shown.length === 0) {
    return wrap(`<p class="queue-empty">${o.filter === "all" ? "Nothing happened yet. Changes to tasks show here." : "No such events in the recent history."}</p>`);
  }
  let html = "";
  let day = "";
  // The line sits below the new events. It closes the list when each shown event is new.
  let sinceShown = !o.seen || shown[0].eventId <= o.seen.id;
  const since = (): string => {
    sinceShown = true;
    const seenAt = new Date(o.seen!.at);
    const when = dayKey(seenAt) === dayKey(o.now) ? clock(seenAt) : `${seenAt.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}, ${clock(seenAt)}`;
    return `<div class="since">New since your last visit, ${when}</div>`;
  };
  for (const item of shown) {
    if (!sinceShown && item.eventId <= o.seen!.id) html += since();
    const at = new Date(item.at);
    if (dayKey(at) !== day) {
      day = dayKey(at);
      html += `<h2 class="day">${dayHeading(at, o.now)}</h2>`;
    }
    html += `<div class="ev"><time datetime="${escapeHtml(item.at)}">${clock(at)}</time><span class="dot ${item.tone}">${icon(item.icon)}</span>
        <div class="what">${item.what}${item.quote ? `<div class="quote">${escapeHtml(item.quote)}</div>` : ""}</div><span class="proj">${escapeHtml(item.project)}</span></div>`;
  }
  if (!sinceShown) html += since();
  return wrap(html);
}
