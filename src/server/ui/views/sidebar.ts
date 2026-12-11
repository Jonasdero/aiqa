import { escapeHtml, icon } from "../util";

export type SidebarView = "inbox" | "activity" | "backlog" | "board" | "search" | "stats" | "projects" | "papercuts";

type NavItem = { view: SidebarView; hash: string; label: string; icon: string; chord: string };

const WORK: NavItem[] = [
  { view: "inbox", hash: "#/", label: "Inbox", icon: "inbox", chord: "g i" },
  { view: "activity", hash: "#/activity", label: "Activity", icon: "activity", chord: "g a" },
  { view: "backlog", hash: "#/backlog", label: "Backlog", icon: "backlog", chord: "g l" },
  { view: "board", hash: "#/board", label: "Board", icon: "board", chord: "g b" },
];
const MAINTAIN: NavItem[] = [
  { view: "papercuts", hash: "#/papercuts", label: "Papercuts", icon: "cut", chord: "g x" },
  { view: "projects", hash: "#/projects", label: "Projects", icon: "projects", chord: "g p" },
  { view: "stats", hash: "#/stats", label: "Stats", icon: "stats", chord: "g t" },
];

export function renderSidebar(o: {
  view: SidebarView;
  projects: string[];
  projectFilter: string;
  // null until the first board load is in: a count of 0 would claim that nothing waits.
  counts: { inbox: number; backlog: number; papercuts: number; inProgress: number; queued: number; fixing: number } | null;
  newEvents: number;
  // True when the open papercuts passed the nudge threshold.
  papercutWarn: boolean;
  auditOn: boolean;
}): string {
  const count: Partial<Record<SidebarView, string>> = {};
  if (o.counts) {
    if (o.counts.inbox > 0) count.inbox = `<span class="n hot" title="${o.counts.inbox} need you">${o.counts.inbox}</span>`;
    if (o.counts.backlog > 0) count.backlog = `<span class="n">${o.counts.backlog}</span>`;
    if (o.counts.papercuts > 0) {
      count.papercuts = `<span class="n${o.papercutWarn ? " warn" : ""}" title="${o.counts.papercuts} open papercuts">${o.counts.papercuts}</span>`;
    }
  }
  if (o.newEvents > 0) count.activity = `<span class="n">${o.newEvents} new</span>`;

  const link = (item: NavItem) =>
    `<a href="${item.hash}" data-action="nav" data-view="${item.view}" title="${item.label} (${item.chord})"${item.view === o.view ? ` aria-current="page"` : ""}>${icon(item.icon)}${item.label}${count[item.view] ?? ""}</a>`;

  const options = [`<option value="">All projects</option>`]
    .concat(o.projects.map((p) => `<option value="${escapeHtml(p)}"${p === o.projectFilter ? " selected" : ""}>${escapeHtml(p)}</option>`))
    .join("");

  const agents = o.counts
    ? `<div><span class="pulse${o.counts.inProgress > 0 ? " on" : ""}"></span><b>${o.counts.inProgress}</b> in progress with agents</div>
       <div><b>${o.counts.queued}</b> queued · <b>${o.counts.fixing}</b> fixing a failed test</div>`
    : `<div>Loading…</div>`;

  return `
    <aside class="side">
      <div class="brand"><span class="mark"><svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3.5 8.5 3 3 6-7"/></svg></span>aiqa</div>
      <button class="jump" data-action="open-palette">${icon("search")}Search or jump to<kbd>⌘K</kbd></button>
      <label class="scope"><span class="visually-hidden">Project</span><select data-role="project-filter">${options}</select>${icon("updown")}</label>
      <nav class="nav" aria-label="Views">
        ${WORK.map(link).join("")}
        <div class="nav-label">Maintain</div>
        ${MAINTAIN.map(link).join("")}
      </nav>
      <div class="grow"></div>
      <button class="new" data-action="open-new-task">${icon("plus")}New task<kbd>C</kbd></button>
      <div class="agents">${agents}</div>
      <div class="side-foot">
        <span title="${o.auditOn ? "Every change is committed to the git audit log" : "Run aiqa git init to record every change in git"}">Audit log ${o.auditOn ? "on" : "off"}</span>
        <button class="iconbtn" data-action="open-help" title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">?</button>
      </div>
    </aside>`;
}
