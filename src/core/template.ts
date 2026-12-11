// Per (project, type, risk) task template: prefilled acceptance-criteria lines, manual-test-plan
// lines, and a regression-required default that `aiqa new` looks up so agents creating a task of a
// kind that's been seen before (e.g. "bug" in project "checkout" at "high" risk) get a consistent
// starting checklist instead of an empty one (FEAT-09, QA-0061). Keyed on the exact (project, type,
// risk) triple -- see src/core/store.ts's loadTaskTemplate for the lookup, and buildTaskBody in
// task.ts for how criteria/testplan lines are rendered into the new task's body when a template
// matches. Deliberately no wildcard/fallback matching across risk levels: a task with no exact match
// behaves exactly as before this feature existed (empty checklist, regression_required defaulting
// to false unless --regression-required is passed explicitly).
export type TaskTemplate = {
  project: string;
  type: string;
  risk: string;
  criteria: string[];
  testplan: string[];
  regressionRequired: boolean;
  createdAt: string;
  updatedAt: string;
};

export function formatTaskTemplate(template: TaskTemplate): string {
  const lines = [
    `Project: ${template.project}`,
    `Type: ${template.type}`,
    `Risk: ${template.risk}`,
    `Regression required: ${template.regressionRequired ? "true" : "false"}`,
    `Criteria:`,
    ...(template.criteria.length ? template.criteria.map((c) => `  - ${c}`) : ["  (none)"]),
    `Test plan:`,
    ...(template.testplan.length ? template.testplan.map((t) => `  - ${t}`) : ["  (none)"]),
    `Created: ${template.createdAt}`,
    `Updated: ${template.updatedAt}`,
  ];
  return lines.join("\n");
}
