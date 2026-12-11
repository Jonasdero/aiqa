import { evidenceUrl } from "../api";
import type { TaskDetail, TaskGit } from "../api";
import {
  age,
  escapeHtml,
  icon,
  moveTargetStatuses,
  parseBulletLines,
  parseChecklist,
  parseSections,
  relativeTimeHtml,
  riskLabel,
  statusColorVar,
  statusLabel,
  typeLabel,
} from "../util";

export type Banner = { kind: "error" | "notice"; text: string } | null;

export function resultChip(sections: Map<string, string[]>): string {
  const lines = sections.get("Test Result") ?? [];
  const text = lines.join("\n");
  const dateMatch = text.match(/Date:\s*(.+)/);
  const resultMatch = text.match(/Result:\s*(\w+)/i);
  const evidenceMatch = text.match(/Evidence:\s*(.*)/);
  if (!resultMatch) return `<span class="result-chip none">no result yet</span>`;
  const result = resultMatch[1].toLowerCase();
  const cls = result === "pass" ? "pass" : result === "fail" ? "fail" : "unknown";
  const label = result === "pass" ? "PASS" : result === "fail" ? "FAIL" : escapeHtml(result.toUpperCase());
  return `<span class="result-chip ${cls}">${label}</span>
    ${dateMatch ? `<span class="result-date">${relativeTimeHtml(dateMatch[1], "")}</span>` : ""}
    ${evidenceMatch && evidenceMatch[1] ? `<div class="result-note">${escapeHtml(evidenceMatch[1])}</div>` : ""}`;
}

// `section` identifies which checklist this is to the check-toggle API (see commands/check.ts's
// CHECK_SECTIONS) — omit it to render a read-only checklist.
export function checklistHtml(
  lines: string[],
  section?: "acceptance" | "test-plan",
  busy?: boolean,
  draft = "",
  optimisticCheck?: { section: string; index: number } | null
): string {
  const items = parseChecklist(lines);
  const list =
    items.length === 0
      ? `<p class="muted">None yet.</p>`
      : `<ul class="steps">${items
          .map((i, idx) => {
            const interactive = section && !busy;
            const attrs = interactive
              ? `data-action="do-check" data-section="${section}" data-index="${idx}"`
              : "disabled";
            const checked =
              optimisticCheck && section && optimisticCheck.section === section && optimisticCheck.index === idx
                ? !i.checked
                : i.checked;
            return `<li class="${checked ? "checked" : ""}"><label><input type="checkbox" ${checked ? "checked" : ""} ${attrs} />${escapeHtml(i.text)}</label></li>`;
          })
          .join("")}</ul>`;
  return `${list}${section ? checklistAddFormHtml(section, busy, draft) : ""}`;
}

function checklistAddFormHtml(section: "acceptance" | "test-plan", busy?: boolean, draft = ""): string {
  const action = section === "acceptance" ? "add-criterion" : "add-testplan-item";
  const role = section === "acceptance" ? "add-criterion-input" : "add-testplan-input";
  const label = section === "acceptance" ? "Add a criterion" : "Add a test step";
  return `<div class="add-row">
    <input type="text" class="input" data-role="${role}" placeholder="${label}" aria-label="${label}" value="${escapeHtml(draft)}" ${busy ? "disabled" : ""} />
    <button class="btn" data-action="${action}" ${busy ? "disabled" : ""}>Add</button>
  </div>`;
}

function checkedCount(lines: string[]): string {
  const items = parseChecklist(lines);
  if (items.length === 0) return "";
  return `<span>${items.filter((i) => i.checked).length} of ${items.length} done</span>`;
}

function timelineHtml(lines: string[]): string {
  const items = parseBulletLines(lines);
  if (items.length === 0) return `<p class="muted">No history yet.</p>`;
  return `<div class="timeline">${items
    .map((i) => `<div class="timeline-item">${i.ts ? relativeTimeHtml(i.ts, "ts") : `<span class="ts"></span>`}<span>${escapeHtml(i.text)}</span></div>`)
    .join("")}</div>`;
}

// Comment text can have several lines (see parseBulletLines), so the body keeps its line breaks
// through `white-space: pre-wrap` in the stylesheet.
function commentsHtml(items: { ts: string; text: string }[]): string {
  return `<div class="comment-thread">${items
    .map(
      (i) => `<div class="comment-item">
        <div class="comment-item-header">${i.ts ? relativeTimeHtml(i.ts, "") : ""}</div>
        <div class="comment-item-body">${escapeHtml(i.text)}</div>
      </div>`
    )
    .join("")}</div>`;
}

// `aiqa attach --caption` writes "- <ts>: <path> | <caption>" bullets under `## Evidence` (see
// commands/attach.ts); listEvidence() only returns the on-disk filenames, so the caption text has
// to be recovered from the body's Evidence section and matched back to its file by basename.
function evidenceCaptions(sectionLines: string[]): Map<string, string> {
  const captions = new Map<string, string>();
  for (const { text } of parseBulletLines(sectionLines)) {
    const sep = text.indexOf(" | ");
    if (sep === -1) continue;
    const evidencePath = text.slice(0, sep);
    const caption = text.slice(sep + 3);
    const filename = evidencePath.split("/").pop() ?? evidencePath;
    if (caption) captions.set(filename, caption);
  }
  return captions;
}

function evidenceHtml(taskId: string, files: string[], sectionLines: string[], busy: boolean): string {
  const captions = evidenceCaptions(sectionLines);
  const shots = files
    .map((f) => {
      const url = escapeHtml(evidenceUrl(taskId, f));
      const caption = captions.get(f);
      return `<figure class="evidence-item">
        <img class="evidence-thumb" src="${url}" alt="${escapeHtml(caption ?? f)}" data-action="open-lightbox" data-src="${url}" tabindex="0" role="button" />
        ${caption ? `<figcaption class="evidence-caption">${escapeHtml(caption)}</figcaption>` : ""}
      </figure>`;
    })
    .join("");
  return `<div class="evi">${shots}
      <label class="drop">${icon("plus")}<span>Add a screenshot (PNG)</span>
        <input type="file" class="visually-hidden" accept="image/png" data-role="evidence-file-input" ${busy ? "disabled" : ""} />
      </label>
    </div>
    <div class="add-row">
      <input type="text" class="input" data-role="evidence-caption-input" placeholder="Caption for the next screenshot (optional)" aria-label="Caption for the next screenshot" ${busy ? "disabled" : ""} />
    </div>`;
}

function regressionAddFormHtml(busy: boolean, draft: { mode: string; title: string; command: string; expected: string }): string {
  const isCommand = draft.mode === "command";
  const dis = busy ? "disabled" : "";
  return `<div class="add-row">
    <select class="input" data-role="regression-mode-select" aria-label="Kind of regression test" ${dis}>
      <option value="manual" ${draft.mode === "manual" ? "selected" : ""}>Manual</option>
      <option value="command" ${isCommand ? "selected" : ""}>Command</option>
    </select>
    <input type="text" class="input" data-role="regression-title-input" placeholder="Title" aria-label="Title" value="${escapeHtml(draft.title)}" ${dis} />
    ${isCommand ? `<input type="text" class="input" data-role="regression-command-input" placeholder="Command" aria-label="Command" value="${escapeHtml(draft.command)}" ${dis} />` : ""}
    ${isCommand ? `<input type="text" class="input" data-role="regression-expected-input" placeholder="Expected" aria-label="Expected" value="${escapeHtml(draft.expected)}" ${dis} />` : ""}
    <button class="btn" data-action="add-regression" ${dis}>Add</button>
  </div>`;
}

// The add form either creates a new task as a child, or links a task that already exists.
export type SubtaskDraft = { mode: "new" | "existing"; title: string; existingId: string };

function subtasksListHtml(children: { id: string; title: string; status: string }[]): string {
  if (children.length === 0) return `<p class="muted">No subtasks yet.</p>`;
  return `<ul class="plain-list">${children
    .map(
      (c) =>
        `<li><button class="link mono" data-action="open-task" data-id="${escapeHtml(c.id)}">${escapeHtml(c.id)}</button><span>${escapeHtml(c.title)}</span><span class="muted">${escapeHtml(statusLabel(c.status))}</span></li>`
    )
    .join("")}</ul>`;
}

function subtaskAddFormHtml(busy: boolean, draft: SubtaskDraft): string {
  const isExisting = draft.mode === "existing";
  const dis = busy ? "disabled" : "";
  return `<div class="add-row">
    <select class="input" data-role="subtask-mode-select" aria-label="New or existing task" ${dis}>
      <option value="new" ${!isExisting ? "selected" : ""}>Create new</option>
      <option value="existing" ${isExisting ? "selected" : ""}>Link existing</option>
    </select>
    ${
      isExisting
        ? `<input type="text" class="input" data-role="subtask-existing-input" placeholder="Task id (e.g. QA-0042)" aria-label="Task id" value="${escapeHtml(draft.existingId)}" ${dis} />`
        : `<input type="text" class="input" data-role="subtask-title-input" placeholder="Title" aria-label="Title" value="${escapeHtml(draft.title)}" ${dis} />`
    }
    <button class="btn" data-action="add-subtask" ${dis}>${isExisting ? "Link" : "Create and link"}</button>
  </div>`;
}

// `kind` (the task's `type`) selects the workflow. moveTargetStatuses already leaves out the
// current status and the statuses that only a dedicated command may set.
function movePopoverHtml(current: string, kind: string): string {
  const targets = moveTargetStatuses(kind, current);
  return `<div class="popover" data-role="move-popover">
    ${
      targets.length === 0
        ? `<p class="muted">No move is possible from here.</p>`
        : targets
            .map(
              (s) =>
                `<button data-action="do-move" data-status="${s}"><span class="status-dot" style="background:${statusColorVar(s)}"></span>${statusLabel(s)}</button>`
            )
            .join("")
    }
  </div>`;
}

export function bannerHtml(banner: Banner): string {
  if (!banner) return "";
  return `<div class="banner ${banner.kind}" role="${banner.kind === "error" ? "alert" : "status"}">
    <span>${escapeHtml(banner.text)}</span>
    <button class="dismiss" data-action="dismiss-banner" aria-label="Dismiss">${icon("x")}</button>
  </div>`;
}

function gitHtml(git: TaskGit | null): string {
  if (!git) return `<p class="muted">Loading…</p>`;
  if (!git.enabled) {
    return `<p class="muted">The audit log is off. Run <span class="mono">aiqa git init</span> to turn it on.</p>`;
  }
  const log = git.log
    .map((e) => `<div class="git-log-entry"><span class="hash mono">${escapeHtml(e.hash)}</span><span>${escapeHtml(e.subject)}</span></div>`)
    .join("");
  return `
    <div class="git-log">${log || `<p class="muted">No commits for this task yet.</p>`}</div>
    ${git.diff.trim() ? `<pre class="git-diff">${escapeHtml(git.diff)}</pre>` : `<p class="muted">No uncommitted changes.</p>`}
  `;
}

// The pill at the right of the crumbs: what the task waits for, and for how long.
function stateHtml(status: string, updatedAt: string, nowMs: number): string {
  const since = age(updatedAt, nowMs).long;
  const waiting: Record<string, string> = {
    ready_for_manual_test: "Waiting for your test",
    ready_for_final_review: "Waiting for your review",
  };
  const tone = waiting[status]
    ? "wait"
    : status === "blocked" || status === "manual_test_failed"
      ? "fail"
      : status === "done"
        ? "pass"
        : "plain";
  const label = waiting[status] ?? (status === "backlog" ? "In backlog" : statusLabel(status));
  const text = status === "done" || !since ? label : `${label} · ${since}`;
  return `<span class="state ${tone}" title="Last change: ${escapeHtml(updatedAt)}">${tone === "wait" ? icon("clock") : ""}${escapeHtml(text)}</span>`;
}

function refsHtml(data: TaskDetail["data"]): string {
  const refs: string[] = [];
  if (data.branch) refs.push(`<span class="ref mono" title="Branch">${icon("branch")}${escapeHtml(data.branch)}</span>`);
  if (data.pr) {
    refs.push(
      /^https?:\/\//.test(data.pr)
        ? `<a class="ref mono" href="${escapeHtml(data.pr)}" target="_blank" rel="noopener noreferrer" title="Pull request">${escapeHtml(data.pr.replace(/^https?:\/\//, ""))}</a>`
        : `<span class="ref mono" title="Pull request">${escapeHtml(data.pr)}</span>`
    );
  }
  if (data.commit) refs.push(`<span class="ref mono" title="Commit">${escapeHtml(data.commit.slice(0, 10))}</span>`);
  return refs.length ? `<div class="refs">${refs.join("")}</div>` : "";
}

function moreHtml(key: string, label: string, count: string, open: boolean, inner: string): string {
  return `<details class="more" data-more="${key}" ${open ? "open" : ""}>
    <summary>${icon("chev")}<span>${label}</span>${count ? `<span class="muted">${count}</span>` : ""}</summary>
    <div class="more-body">${inner}</div>
  </details>`;
}

function kbd(key: string): string {
  return `<kbd aria-hidden="true">${key}</kbd>`;
}

// The bar at the foot of the sheet. The buttons depend on the status. The text box always holds
// the note: a verdict sends it along, "Comment only" posts it without a status change.
function verdictHtml(task: TaskDetail, busy: boolean, commentDraft: string, movePopoverOpen: boolean, noteHint: boolean): string {
  const { data } = task;
  const dis = busy ? "disabled" : "";
  const targets = moveTargetStatuses(data.type, data.status);
  let placeholder = "Add a comment";
  let buttons = `<button class="btn" data-action="submit-comment" ${dis}>Comment</button>`;
  let hints: string[] = [];
  let commentOnly = false;

  if (data.status === "ready_for_manual_test") {
    placeholder = "What did you see? A fail needs a note.";
    buttons = `<button class="btn fail" data-action="do-fail" ${dis}>Fail ${kbd("F")}</button>
      <button class="btn pass" data-action="do-pass" ${dis}>Pass ${kbd("P")}</button>`;
    hints = [
      data.regression_required === "true" ? "Pass sends it to regression." : "Pass sends it to final review.",
      "Fail returns it to the agent with your note.",
    ];
    commentOnly = true;
  } else if (data.status === "ready_for_final_review") {
    placeholder = "Add a comment (optional)";
    buttons = `<button class="btn primary" data-action="do-done" ${dis}>Done ${kbd("D")}</button>`;
    hints = ["Done closes the task. The server refuses it while the Definition of Done has an open point."];
    commentOnly = true;
  } else if (data.status === "backlog") {
    placeholder = "Add a comment for the agent (optional)";
    const canSend = targets.includes("ready_for_ai");
    buttons = `${targets.includes("archived") ? `<button class="btn" data-action="do-archive" ${dis}>Archive ${kbd("E")}</button>` : ""}
      <button class="btn" data-action="do-priority" data-mode="top" ${dis}>To top ${kbd("T")}</button>
      ${canSend ? `<button class="btn primary" data-action="do-send-ai" ${dis}>Send to AI ${kbd("A")}</button>` : ""}`;
    hints = canSend ? ["Send to AI moves it to Ready for AI. The next free agent picks the top task."] : [];
    commentOnly = true;
  }

  return `<div class="verdict">
    <div class="verdict-in">
      <textarea data-role="comment-input" aria-label="Note" placeholder="${placeholder}" ${busy ? "readonly" : ""} ${noteHint ? `aria-invalid="true"` : ""}>${escapeHtml(commentDraft)}</textarea>
      <div class="verdict-actions">${buttons}</div>
      <div class="hint">
        ${noteHint ? `<span class="note-hint" role="alert">Write a note first. A fail needs one.</span>` : hints.map((h) => `<span>${h}</span>`).join("")}
        <span class="hint-links">
          ${commentOnly ? `<button class="link" data-action="submit-comment" ${dis}>Comment only</button>` : ""}
          <button class="link" data-action="open-move-popover" aria-expanded="${movePopoverOpen}" ${dis}>Move to…</button>
          ${movePopoverOpen ? movePopoverHtml(data.status, data.type) : ""}
        </span>
      </div>
    </div>
  </div>`;
}

// One task as a sheet: what the agent did, what to check, and the verdict bar. `overlay` renders
// it as a dialog over a view that has no list (board, search, activity).
export function renderDetail(opts: {
  task: TaskDetail;
  git: TaskGit | null;
  movePopoverOpen: boolean;
  banner: Banner;
  busy: boolean;
  commentDraft: string;
  criterionDraft: string;
  testPlanDraft: string;
  regressionDraft: { mode: string; title: string; command: string; expected: string };
  subtaskDraft: SubtaskDraft;
  optimisticCheck?: { section: string; index: number } | null;
  overlay?: boolean;
  moreOpen?: ReadonlySet<string>;
  noteHint?: boolean;
  nav?: { prev: string | null; next: string | null } | null;
  nowMs?: number;
}): string {
  const { task, git, movePopoverOpen, banner, busy, commentDraft, criterionDraft, testPlanDraft, regressionDraft, subtaskDraft, optimisticCheck } = opts;
  const { overlay = false, moreOpen = new Set<string>(), noteHint = false, nav = null, nowMs = Date.now() } = opts;
  const { data } = task;
  const sections = parseSections(task.body);
  const id = escapeHtml(data.id);

  const contextText = (sections.get("Context") ?? []).join("\n").trim();
  const implNotes = (sections.get("Implementation Notes") ?? []).join("\n").trim();
  const refs = refsHtml(data);
  const testPlan = sections.get("Manual Test Plan") ?? [];
  const criteria = sections.get("Acceptance Criteria") ?? [];
  // An agent hands a task over with a comment, so the newest comment leads the sheet.
  const comments = parseBulletLines(sections.get("Comments") ?? []);
  const latest = comments[comments.length - 1];
  const earlier = comments.slice(0, -1).reverse();
  const hasResult = /Result:\s*\w+/i.test((sections.get("Test Result") ?? []).join("\n"));
  const risk = riskLabel(data.risk);

  const navBtn = (target: string | null, dir: "up" | "down", label: string) =>
    `<button class="iconbtn" data-action="open-task" ${target ? `data-id="${escapeHtml(target)}"` : "disabled"} aria-label="${label}" title="${label}">${icon(dir)}</button>`;

  const crumbs = `<div class="crumbs">
      <span class="mono">${id}</span>
      <span>${escapeHtml(data.project)} · ${typeLabel(data.type)}${risk ? ` · <span class="risk">${risk}</span>` : ""}</span>
      ${task.parent ? `<button class="link mono" data-action="open-task" data-id="${escapeHtml(task.parent.id)}" title="${escapeHtml(task.parent.title)}">in ${escapeHtml(task.parent.id)}</button>` : ""}
      ${stateHtml(data.status, data.updated_at, nowMs)}
      <span class="nextprev">
        ${nav ? navBtn(nav.prev, "up", "Previous task (K)") + navBtn(nav.next, "down", "Next task (J)") : ""}
        ${overlay ? `<button class="iconbtn" data-action="close-drawer" aria-label="Close" title="Close (Esc)">${icon("x")}</button>` : ""}
      </span>
    </div>`;

  const details = `
    <dl class="meta">
      <div><dt>Status</dt><dd>${statusLabel(data.status)}</dd></div>
      <div><dt>Risk</dt><dd>${escapeHtml(data.risk)}</dd></div>
      <div><dt>Priority</dt><dd>${data.priority}</dd></div>
      <div><dt>Repo</dt><dd class="mono">${escapeHtml(data.repo || "none")}</dd></div>
      <div><dt>Created</dt><dd>${relativeTimeHtml(data.created_at, "")}</dd></div>
      <div><dt>Updated</dt><dd>${relativeTimeHtml(data.updated_at, "")}</dd></div>
    </dl>
    <div class="add-row">
      <button class="btn" data-action="do-priority" data-mode="top" ${busy ? "disabled" : ""}>To top</button>
      <button class="btn" data-action="do-priority" data-mode="bottom" ${busy ? "disabled" : ""}>To bottom</button>
      <button class="btn danger" data-action="do-delete" ${busy ? "disabled" : ""}>Delete task</button>
    </div>
    <h4>Audit log</h4>
    ${gitHtml(git)}`;

  const body = `
    <div class="sheet-scroll" data-scroll="sheet:${id}">
      <div class="sheet-inner">
        ${crumbs}
        <h2 class="task-title">${escapeHtml(task.title)}</h2>
        ${bannerHtml(banner)}

        ${
          implNotes || (refs && !latest)
            ? `<div class="sec"><h3>What the agent did</h3><div class="agent-note">${implNotes ? `<p class="prose">${escapeHtml(implNotes)}</p>` : ""}${refs}</div></div>`
            : ""
        }

        ${
          latest
            ? `<div class="sec"><h3>Latest comment ${latest.ts ? `<span>${relativeTimeHtml(latest.ts, "")}</span>` : ""}</h3><div class="agent-note"><p class="prose">${escapeHtml(latest.text)}</p>${implNotes ? "" : refs}</div></div>`
            : ""
        }

        ${contextText && contextText !== "(none)" ? `<div class="sec"><h3>Context</h3><p class="prose">${escapeHtml(contextText)}</p></div>` : ""}

        <div class="sec"><h3>Test plan ${checkedCount(testPlan)}</h3>
          ${checklistHtml(testPlan, "test-plan", busy, testPlanDraft, optimisticCheck)}
          ${hasResult ? `<div class="result">${resultChip(sections)}</div>` : ""}
        </div>

        <div class="cols">
          <div class="sec"><h3>Acceptance criteria ${checkedCount(criteria)}</h3>
            ${checklistHtml(criteria, "acceptance", busy, criterionDraft, optimisticCheck)}
          </div>
          <div class="sec"><h3>Evidence ${task.evidence.length ? `<span>${task.evidence.length}</span>` : ""}</h3>
            ${evidenceHtml(data.id, task.evidence, sections.get("Evidence") ?? [], busy)}
          </div>
        </div>

        ${earlier.length ? `<div class="sec"><h3>Earlier comments <span>${earlier.length}</span></h3>${commentsHtml(earlier)}</div>` : ""}

        <div class="mores">
          ${moreHtml("history", "History", "", moreOpen.has("history"), timelineHtml(sections.get("History") ?? []))}
          ${moreHtml(
            "regression",
            "Regression tests",
            task.regressions.length ? String(task.regressions.length) : "",
            moreOpen.has("regression"),
            `${
              task.regressions.length === 0
                ? `<p class="muted">No regression tests yet.</p>`
                : `<ul class="plain-list">${task.regressions.map((r) => `<li><span class="mono">${escapeHtml(r.id)}</span><span>${escapeHtml(r.title)}</span></li>`).join("")}</ul>`
            }${regressionAddFormHtml(busy, regressionDraft)}`
          )}
          ${moreHtml(
            "subtasks",
            "Subtasks",
            task.children.length ? String(task.children.length) : "",
            moreOpen.has("subtasks"),
            `${subtasksListHtml(task.children)}${subtaskAddFormHtml(busy, subtaskDraft)}`
          )}
          ${moreHtml("details", "Details", "", moreOpen.has("details"), details)}
        </div>
      </div>
    </div>
    ${verdictHtml(task, busy, commentDraft, movePopoverOpen, noteHint)}`;

  return overlay
    ? `<div class="sheet drawer" role="dialog" aria-modal="true" aria-label="Task ${id}" data-role="sheet">${body}</div>`
    : `<section class="sheet" aria-label="Task ${id}" data-role="sheet">${body}</section>`;
}
