import { escapeHtml, icon } from "../util";
import type { DupCandidate } from "../api";
import { bannerHtml, type Banner } from "./detail";
// Phase 10 widened the task-kind vocabulary from 3 to 11 (src/core/workflow.ts) -- TASK_KINDS is
// the single source of truth for that list, so the new-task Type dropdown is derived from it
// instead of hand-listing 3 of the 11 kinds a second time here.
import { TASK_KINDS, type TaskKind } from "../../../core/workflow";

export type NewTaskForm = {
  type: TaskKind | "epic";
  // The Project <select>'s current value: an existing project name, "" (nothing chosen yet), or the
  // NEW_PROJECT_SENTINEL when the operator is creating a brand-new project (in which case the
  // effective project name comes from `newProjectName` below).
  project: string;
  // Only meaningful while project === NEW_PROJECT_SENTINEL: the brand-new project name being typed.
  // Optional so existing NewTaskForm literals keep compiling.
  newProjectName?: string;
  title: string;
  description: string;
  risk: string;
  regressionRequired: boolean;
};

// Sentinel Project <select> value that reveals the "new project name" text input beneath it, so a
// brand-new project can still be created from the dropdown without a free-text field on every task.
export const NEW_PROJECT_SENTINEL = "__new__";

export const NEW_TASK_DEFAULTS: NewTaskForm = {
  type: "bug",
  project: "",
  title: "",
  description: "",
  risk: "medium",
  regressionRequired: false,
};

// Maps the new-task modal's Type dropdown value to the create request's task type + optional role.
// An "epic" is modeled as a normal `feature` task carrying `role: "epic"` (matching `aiqa new
// --role epic` / new.ts); every other value is a plain task type with no role. Pure so the mapping
// is unit-testable without a DOM (see test/server/ui/main.test.ts).
export function resolveNewTaskType(formType: string): { type: TaskKind; role?: "epic" } {
  if (formType === "epic") return { type: "feature", role: "epic" };
  return { type: formType as TaskKind };
}

// Candidates from a 409 duplicate_candidates refusal, each with the three decisions. All candidate
// text is escaped; ids are escaped for the attribute and href too.
export function dupCandidatesHtml(candidates: DupCandidate[] | null | undefined, busy = false): string {
  if (!candidates || candidates.length === 0) return "";
  const dis = busy ? " disabled" : "";
  const rows = candidates.map((c) => {
    const id = escapeHtml(c.candidateId);
    return `<li class="dup-candidate" data-role="dup-candidate">
        <a href="#/task/${id}" target="_blank" rel="noopener"><span class="mono">${id}</span></a>
        <span class="dup-status">[${escapeHtml(c.status)}]</span> ${escapeHtml(c.title)}
        <div class="dup-actions">
          <button class="btn" data-action="dup-reuse" data-id="${id}"${dis}>Use existing</button>
          <button class="btn" data-action="dup-related" data-id="${id}"${dis}>Create as related</button>
          <button class="btn" data-action="dup-new"${dis}>Create anyway</button>
        </div>
      </li>`;
  }).join("");
  return `<div class="dup-prompt" data-role="dup-prompt">
      <p>Similar open tasks exist. Nothing was created. "Use existing" adds your title and description as a comment on that task.</p>
      <ul>${rows}</ul>
    </div>`;
}

export function renderNewTask(form: NewTaskForm, banner: Banner, busy: boolean, projects: string[], dup: DupCandidate[] | null = null): string {
  const typeOption = (t: string, label: string) => `<option value="${t}"${form.type === t ? " selected" : ""}>${label}</option>`;
  const riskOption = (r: string) => `<option value="${r}"${form.risk === r ? " selected" : ""}>${r}</option>`;
  const projectOption = (p: string) => `<option value="${escapeHtml(p)}"${form.project === p ? " selected" : ""}>${escapeHtml(p)}</option>`;
  const inNewProjectMode = form.project === NEW_PROJECT_SENTINEL;
  const newProjectRow = inNewProjectMode
    ? `<label class="form-row form-row--new-project">
            <span class="form-label"></span>
            <input type="text" data-role="new-task-project-new" value="${escapeHtml(form.newProjectName ?? "")}" placeholder="new project name" />
          </label>`
    : "";
  return `
    <div class="modal-overlay" data-action="close-new-task">
      <div class="modal" data-action="noop" data-role="new-task-panel" role="dialog" aria-modal="true" aria-label="New task">
        <div class="modal-header">
          <h3>New task</h3>
          <button class="close-btn" data-action="close-new-task" aria-label="Close">${icon("x")}</button>
        </div>
        <div class="modal-body">
          ${bannerHtml(banner)}
          ${dupCandidatesHtml(dup, busy)}
          <label class="form-row">
            <span class="form-label">Type</span>
            <select data-role="new-task-type">${TASK_KINDS.map((k) => typeOption(k, k)).join("")}${typeOption("epic", "epic")}</select>
          </label>
          <label class="form-row">
            <span class="form-label">Project</span>
            <select data-role="new-task-project">
              <option value=""${form.project === "" ? " selected" : ""}>Select project…</option>
              ${projects.map(projectOption).join("")}
              <option value="${NEW_PROJECT_SENTINEL}"${inNewProjectMode ? " selected" : ""}>New project…</option>
            </select>
          </label>
          ${newProjectRow}
          <label class="form-row">
            <span class="form-label">Title</span>
            <input type="text" data-role="new-task-title" value="${escapeHtml(form.title)}" placeholder="Boundary matcher bug" />
          </label>
          <label class="form-row form-row--stacked">
            <span class="form-label">Description</span>
            <textarea data-role="new-task-description" rows="4" placeholder="What's wrong, and what should happen instead?">${escapeHtml(form.description)}</textarea>
          </label>
          <label class="form-row">
            <span class="form-label">Risk</span>
            <select data-role="new-task-risk">${riskOption("low")}${riskOption("medium")}${riskOption("high")}${riskOption("regulated")}</select>
          </label>
          <label class="form-row form-row--checkbox">
            <input type="checkbox" data-role="new-task-regression" ${form.regressionRequired ? "checked" : ""} />
            <span class="form-label">Regression coverage required</span>
          </label>
        </div>
        <div class="modal-footer">
          <button class="btn" data-action="close-new-task" ${busy ? "disabled" : ""}>Cancel</button>
          <button class="btn primary" data-action="submit-new-task" ${busy ? "disabled" : ""}>Create</button>
        </div>
      </div>
    </div>`;
}
