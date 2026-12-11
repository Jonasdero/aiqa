import { assertNoMarkdownInjection, assertSingleLine } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { formatTaskTemplate, type TaskTemplate } from "../core/template";
import { loadTaskTemplate, upsertTaskTemplate } from "../core/store";
import { isValidRisk, isValidTaskKind, RISK_LEVELS, TASK_KINDS } from "../core/task";

// Phase 10: this module used to re-declare the three-kind vocabulary and its own isValidTaskType
// guard. Both are gone -- templates are keyed on (project,type,risk) with `type` being a task kind,
// so the legal set here must be exactly TASK_KINDS (src/core/workflow.ts) and nothing else. The
// error strings below are built from TASK_KINDS too, so `aiqa template set --type research` and the
// message a typo produces can never disagree about which kinds exist.

// Splits a `;`-delimited `--criteria`/`--testplan` flag value into trimmed, non-empty checklist
// lines (mirrors the CLI examples in the FEAT-09 spec: `--criteria "line1;line2"`). Each resulting
// line still goes through assertNoMarkdownInjection below, so a line can't smuggle a heading/fence/
// bullet into the rendered task body the way a raw --description could.
export function splitLines(value: string): string[] {
  return value
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function runTemplateSet(flags: Record<string, string | boolean>): TaskTemplate {
  const project = flags.project;
  const type = flags.type;
  const risk = flags.risk;
  if (typeof project !== "string" || !project.trim()) throw new Error("--project is required");
  if (typeof type !== "string" || !type.trim()) throw new Error("--type is required");
  if (typeof risk !== "string" || !risk.trim()) throw new Error("--risk is required");
  assertSingleLine(project, "--project");
  assertSingleLine(type, "--type");
  assertSingleLine(risk, "--risk");
  if (!isValidTaskKind(type)) throw new Error(`--type must be one of: ${TASK_KINDS.join(", ")}`);
  if (!isValidRisk(risk)) throw new Error(`--risk must be one of: ${RISK_LEVELS.join(", ")}`);

  const criteriaFlag = flags.criteria;
  const testplanFlag = flags.testplan;
  if (criteriaFlag !== undefined && typeof criteriaFlag !== "string") {
    throw new Error("--criteria requires a value; if the value itself starts with --, use --criteria=<value>");
  }
  if (testplanFlag !== undefined && typeof testplanFlag !== "string") {
    throw new Error("--testplan requires a value; if the value itself starts with --, use --testplan=<value>");
  }
  const criteria = typeof criteriaFlag === "string" ? splitLines(criteriaFlag) : undefined;
  const testplan = typeof testplanFlag === "string" ? splitLines(testplanFlag) : undefined;
  for (const line of criteria ?? []) assertNoMarkdownInjection(line, "--criteria", { rejectBullets: true });
  for (const line of testplan ?? []) assertNoMarkdownInjection(line, "--testplan", { rejectBullets: true });

  const regressionRequiredFlag = flags["regression-required"];
  const regressionRequired =
    regressionRequiredFlag === undefined
      ? undefined
      : regressionRequiredFlag === true || regressionRequiredFlag === "true";

  if (criteria === undefined && testplan === undefined && regressionRequired === undefined) {
    throw new Error("aiqa template set requires at least one of --criteria, --testplan, --regression-required");
  }

  return withMutationLock(() => upsertTaskTemplate(project, type, risk, { criteria, testplan, regressionRequired }));
}

export function runTemplateShow(project: string, type: string, risk: string): TaskTemplate {
  if (!project.trim()) throw new Error("Project name is required");
  if (!isValidTaskKind(type)) throw new Error(`type must be one of: ${TASK_KINDS.join(", ")}`);
  if (!isValidRisk(risk)) throw new Error(`risk must be one of: ${RISK_LEVELS.join(", ")}`);
  const template = loadTaskTemplate(project, type, risk);
  if (!template) throw new Error(`No template found for: project=${project} type=${type} risk=${risk}`);
  return template;
}

export function formatTemplateShow(template: TaskTemplate): string {
  return formatTaskTemplate(template);
}
