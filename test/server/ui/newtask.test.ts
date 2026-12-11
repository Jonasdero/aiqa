import { test, expect } from "bun:test";
import { renderNewTask, NEW_TASK_DEFAULTS, NEW_PROJECT_SENTINEL, type NewTaskForm } from "../../../src/server/ui/views/newtask";

test("renderNewTask renders NEW_TASK_DEFAULTS with medium risk selected and everything else empty/unchecked", () => {
  const html = renderNewTask(NEW_TASK_DEFAULTS, null, false, ["photon", "aiqa"]);
  expect(html).toContain(`<option value="medium" selected>medium</option>`);
  expect(html).toContain(`<option value="low">low</option>`);
  expect(html).toContain(`<option value="high">high</option>`);
  expect(html).toContain(`<option value="bug" selected>bug</option>`);
  // Project is now a <select> populated from the projects param, plus a "+ New project…" option.
  expect(html).toContain(`<select data-role="new-task-project">`);
  expect(html).toContain(`<option value="photon">photon</option>`);
  expect(html).toContain(`<option value="aiqa">aiqa</option>`);
  expect(html).toContain(`value="${NEW_PROJECT_SENTINEL}"`);
  // Nothing chosen yet: the placeholder option is selected and no existing project is preselected.
  expect(html).toContain(`<option value="" selected>Select project…</option>`);
  expect(html).not.toContain(`data-role="new-task-project-new"`);
  expect(html).toContain(`data-role="new-task-title" value=""`);
  expect(html).toContain(`data-role="new-task-description" rows="4"`);
  expect(html).not.toMatch(/data-role="new-task-regression"\s+checked/);
});

test("renderNewTask preselects the current project option and preserves other typed values", () => {
  const form: NewTaskForm = {
    type: "feature",
    project: "photon",
    title: "Boundary matcher bug",
    description: "Detailed repro steps here",
    risk: "high",
    regressionRequired: true,
  };
  const html = renderNewTask(form, null, false, ["photon", "aiqa"]);
  expect(html).toContain(`<option value="feature" selected>feature</option>`);
  expect(html).toContain(`<option value="photon" selected>photon</option>`);
  expect(html).toContain(`data-role="new-task-title" value="Boundary matcher bug"`);
  expect(html).toContain("Detailed repro steps here</textarea>");
  expect(html).toContain(`<option value="high" selected>high</option>`);
  expect(html).toMatch(/data-role="new-task-regression"\s+checked/);
});

test("renderNewTask reveals a new-project text input when in new-project mode", () => {
  const form: NewTaskForm = {
    type: "feature",
    project: NEW_PROJECT_SENTINEL,
    newProjectName: "brand-new",
    title: "",
    description: "",
    risk: "medium",
    regressionRequired: false,
  };
  const html = renderNewTask(form, null, false, ["photon"]);
  expect(html).toContain(`<option value="${NEW_PROJECT_SENTINEL}" selected>`);
  expect(html).toContain(`data-role="new-task-project-new" value="brand-new"`);
  expect(html).toContain(`placeholder="new project name"`);
});

test("renderNewTask's default and non-default renders visibly differ", () => {
  const draftForm: NewTaskForm = {
    type: "regression",
    project: "acme",
    title: "Something broke",
    description: "desc",
    risk: "regulated",
    regressionRequired: true,
  };
  const defaultHtml = renderNewTask(NEW_TASK_DEFAULTS, null, false, ["acme"]);
  const draftHtml = renderNewTask(draftForm, null, false, ["acme"]);
  expect(draftHtml).not.toBe(defaultHtml);
});

test("renderNewTask shows duplicate candidates with the three actions and escapes all candidate text", () => {
  const html = renderNewTask(NEW_TASK_DEFAULTS, null, false, ["p"], [
    { candidateId: "QA-0001", title: `<img src=x onerror=alert(1)> "q"`, status: "backlog<b>", score: 72 },
  ]);
  expect(html).toContain(`href="#/task/QA-0001"`);
  expect(html).toContain(`data-action="dup-reuse" data-id="QA-0001"`);
  expect(html).toContain(`data-action="dup-related" data-id="QA-0001"`);
  expect(html).toContain(`data-action="dup-new"`);
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<b>");
  expect(renderNewTask(NEW_TASK_DEFAULTS, null, false, ["p"])).not.toContain("dup-prompt");
});
