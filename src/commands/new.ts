import { DEFAULT_ZONE, isValidZone, requireScope, ZONES, type RequestContext } from "../core/context";
import { getDb } from "../core/db";
import { withMutationLock } from "../core/lock";
import { assertNoMarkdownInjection, assertSingleLine } from "../core/frontmatter";
import { addRelated, createTask, findSimilarOpenTasksDetailed, insertEvent, loadProjectProfile, loadTaskTemplate, taskExists } from "../core/store";
import { splitLines } from "./template";
import { runComment } from "./comment";
import { DUP_MATCHER_VERSION, DuplicateIntakeError, scoreBucket } from "./similar";
import { buildTaskBody, DEFAULT_PRIORITY, isValidRisk, nowIso, RISK_LEVELS, type TaskData, type TaskType } from "../core/task";

export function runNew(type: TaskType, flags: Record<string, string | boolean>, ctx?: RequestContext): string {
  const project = flags.project;
  const title = flags.title;
  const description = flags.description;
  if (typeof project !== "string" || !project.trim()) throw new Error("--project is required");
  if (typeof title !== "string" || !title.trim()) throw new Error("--title is required");
  if (typeof description !== "string" || !description.trim()) throw new Error("--description is required");
  assertSingleLine(project, "--project");
  assertSingleLine(title, "--title");
  assertNoMarkdownInjection(description, "--description");

  // FEAT-02 (QA-0054): when --risk is omitted, fall back to the project's recorded default risk
  // (`aiqa project set --default-risk`) before falling back further to "medium" — lets an agent
  // working across many unrelated projects skip re-deriving/re-typing a risk level every time.
  const projectProfile = typeof flags.risk !== "string" ? loadProjectProfile(project) : null;
  const risk = typeof flags.risk === "string" ? flags.risk : projectProfile?.defaultRisk || "medium";
  const repo = typeof flags.repo === "string" ? flags.repo : "";
  const branch = typeof flags.branch === "string" ? flags.branch : "";
  assertSingleLine(risk, "--risk");
  assertSingleLine(repo, "--repo");
  assertSingleLine(branch, "--branch");
  if (!isValidRisk(risk)) throw new Error(`--risk must be one of: ${RISK_LEVELS.join(", ")}`);

  // Phase 10 (commit 4): --zone <slug>, validated against the fixed ZONES vocabulary
  // (src/core/context.ts), defaulting to DEFAULT_ZONE ('local') so every task created before this
  // flag existed keeps behaving exactly as it does today.
  //
  // Honest gap, named rather than silently implied to be an authorization check: this is MEMBERSHIP
  // validation only (isValidZone), not a requireZone entitlement check -- runNew has no
  // RequestContext to check one against today. The local CLI already resolves to a wildcard grant
  // (localHumanContext()) regardless, so no real caller is currently under-checked by this; HTTP
  // task creation (Phase 13) is the path that will actually need to thread a ctx through here and
  // enforce requireZone on the CREATING principal before this gap can bite.
  const zoneFlag = flags.zone;
  const zone = typeof zoneFlag === "string" ? zoneFlag : DEFAULT_ZONE;
  assertSingleLine(zone, "--zone");
  if (!isValidZone(zone)) throw new Error(`--zone must be one of: ${ZONES.join(", ")}, or a zone already in use`);

  const roleFlag = flags.role;
  if (roleFlag !== undefined && roleFlag !== "epic" && roleFlag !== "task") {
    throw new Error('--role must be "epic" (or "task", the default)');
  }
  const role: "task" | "epic" = roleFlag === "epic" ? "epic" : "task";

  const parentFlag = flags.parent;
  if (parentFlag !== undefined && (typeof parentFlag !== "string" || !parentFlag.trim())) {
    throw new Error("--parent requires a task id value");
  }
  const parentId = typeof parentFlag === "string" ? parentFlag : undefined;
  if (parentId !== undefined) assertSingleLine(parentId, "--parent");
  if (parentId !== undefined && role === "epic") {
    throw new Error("--parent cannot be combined with --role epic; an epic cannot itself have a parent");
  }

  // FEAT-08 (QA-0060): --related-to records a non-hierarchical "related-to" link to an existing
  // task (see core/store.ts's addRelated). Validated up front, before the new task is created, so
  // a bad id fails loudly instead of leaving a freshly-created task with a silently-dropped link.
  const relatedToFlag = flags["related-to"];
  if (relatedToFlag !== undefined && (typeof relatedToFlag !== "string" || !relatedToFlag.trim())) {
    throw new Error("--related-to requires a task id value");
  }
  const relatedToId = typeof relatedToFlag === "string" ? relatedToFlag : undefined;
  if (relatedToId !== undefined) {
    assertSingleLine(relatedToId, "--related-to");
    if (!taskExists(relatedToId)) throw new Error(`Task not found: ${relatedToId}`);
  }

  const dup = resolveDupIntake({ project, title, description, flags, relatedToId, ctx });
  if (dup.reusedId !== undefined) return dup.reusedId;
  // --dup-related routes through the existing --related-to pipeline (validated above/in the helper).
  const effectiveRelatedTo = dup.relatedId;

  // FEAT-09 (QA-0061): an exact (project,type,risk) template (`aiqa template set`) prefills the new
  // task's Acceptance Criteria / Manual Test Plan checklists and supplies a regression-required
  // default, so agents creating a recognized kind of task get a consistent starting checklist
  // instead of an empty one. An explicit --regression-required flag always wins over the template's
  // default; with no matching template (the common case today) this is a no-op and the task is built
  // exactly as before.
  const template = loadTaskTemplate(project, type, risk);
  const regressionRequired =
    flags["regression-required"] !== undefined
      ? flags["regression-required"] === true || flags["regression-required"] === "true"
      : (template?.regressionRequired ?? false);

  // PC-0663: explicit --criteria ("a;b", same syntax as `template set`) replaces the template's.
  const criteriaFlag = flags.criteria;
  if (criteriaFlag !== undefined && typeof criteriaFlag !== "string") {
    throw new Error("--criteria requires a value; if the value itself starts with --, use --criteria=<value>");
  }
  const explicitCriteria = typeof criteriaFlag === "string" ? splitLines(criteriaFlag) : undefined;
  for (const line of explicitCriteria ?? []) assertNoMarkdownInjection(line, "--criteria", { rejectBullets: true });

  const timestamp = nowIso();
  const fields: Omit<TaskData, "id"> = {
    type, project, status: "backlog", risk, priority: DEFAULT_PRIORITY, repo, branch,
    commit: "", pr: "", linear_id: "", github_issue: "",
    regression_required: regressionRequired ? "true" : "false", created_at: timestamp, updated_at: timestamp,
    parent_id: parentId ?? null, role,
  };
  const body = buildTaskBody({ ...fields, id: "" } as TaskData, title, description, {
    criteria: explicitCriteria ?? template?.criteria, testplan: template?.testplan,
  });
  const id = createTask(
    fields,
    body,
    {
      type, project, ...(parentId !== undefined ? { parent_id: parentId } : {}), role,
      ...(effectiveRelatedTo !== undefined ? { related_to: effectiveRelatedTo } : {}),
    },
    ctx,
    zone
  );

  if (effectiveRelatedTo !== undefined) withMutationLock(() => addRelated(id, effectiveRelatedTo));

  dup.record(id);

  return id;
}

// API/MCP body fields -> the CLI flag names resolveDupIntake reads.
export function dupFlagsFromBody(body: Record<string, unknown>): Record<string, string | boolean> {
  return {
    ...(typeof body.dupReuse === "string" ? { "dup-reuse": body.dupReuse } : {}),
    ...(typeof body.dupRelated === "string" ? { "dup-related": body.dupRelated } : {}),
    ...(body.dupNew === true ? { "dup-new": true } : {}),
    ...(body.dupDismiss === true ? { "dup-dismiss": true } : {}),
    ...(body.dupCheck === "review" ? { "dup-check": "review" } : {}),
    ...(body.noDupCheck === true ? { "no-dup-check": true } : {}),
  };
}

// Duplicate gate shared by `aiqa new`, the legacy /api/tasks route and the v1 create route (MCP and
// remote CLI). Open-only matching (closed work is caught by `aiqa similar` / MCP preflight).
// Only medium/high matches count: low-bucket hits are noise, so they print nothing and record no
// event. A medium/high match with no explicit disposition REFUSES creation (DuplicateIntakeError);
// the explicit flags work without --dup-check=review (kept for compatibility). Batch callers pass
// --no-dup-check. Every decision is recorded as a dup_review event (AIQA-0136).
export function resolveDupIntake(input: {
  project: string; title: string; description: string;
  flags: Record<string, string | boolean>; relatedToId?: string; ctx?: RequestContext;
}): { reusedId?: string; relatedId?: string; record: (taskId: string) => void } {
  const { project, title, description, flags, relatedToId, ctx } = input;
  const noDupCheck = flags["no-dup-check"] === true || flags["no-dup-check"] === "true";
  const reviewMode = flags["dup-check"] === "review";
  for (const flag of ["dup-reuse", "dup-related"]) {
    if (flags[flag] === true) throw new Error(`--${flag} requires a task id value`);
  }
  const dupReuse = typeof flags["dup-reuse"] === "string" ? flags["dup-reuse"] : undefined;
  const dupRelated = typeof flags["dup-related"] === "string" ? flags["dup-related"] : undefined;
  const dupNew = flags["dup-new"] === true || flags["dup-new"] === "true";
  const dupDismiss = flags["dup-dismiss"] === true || flags["dup-dismiss"] === "true";
  // Reuse and related write to an EXISTING task (comment / link), so they need task:update on top
  // of the task:create the route already requires.
  if (ctx && (dupReuse !== undefined || dupRelated !== undefined)) requireScope(ctx, "task:update");
  const explicit = dupReuse !== undefined || dupRelated !== undefined || dupNew || dupDismiss;
  // Muse P3-1: review mode and --no-dup-check contradict each other (a decision with zero evidence).
  if (reviewMode && noDupCheck) {
    throw new Error("--dup-check=review cannot be combined with --no-dup-check: review mode needs the duplicate evidence to decide against");
  }
  if (noDupCheck && explicit) {
    throw new Error("--dup-reuse/--dup-related/--dup-new/--dup-dismiss cannot be combined with --no-dup-check");
  }
  // Oracle F7: exactly ONE disposition.
  const providedDispositions =
    (dupReuse !== undefined ? 1 : 0) + (dupRelated !== undefined ? 1 : 0) + (dupNew ? 1 : 0) + (dupDismiss ? 1 : 0);
  if (providedDispositions > 1) {
    throw new Error("pass exactly ONE review disposition: --dup-reuse <id>, --dup-related <id>, --dup-new, or --dup-dismiss");
  }
  if (dupRelated !== undefined && relatedToId !== undefined && dupRelated !== relatedToId) {
    throw new Error(`--dup-related (${dupRelated}) and --related-to (${relatedToId}) disagree; pass only one of them`);
  }
  if (reviewMode && !explicit) {
    throw new Error("--dup-check=review requires an explicit disposition: --dup-reuse <id>, --dup-related <id>, --dup-new, or --dup-dismiss (warning seen but filed anyway)");
  }
  for (const [flag, value] of [["--dup-reuse", dupReuse], ["--dup-related", dupRelated]] as const) {
    if (value === undefined) continue;
    assertSingleLine(value, flag);
    if (!taskExists(value)) throw new Error(`Task not found: ${value}`);
  }

  const matches = noDupCheck
    ? []
    : findSimilarOpenTasksDetailed(title, description, { project, zones: ctx?.zones }).filter((m) => scoreBucket(m.score) !== "low");
  const strongest = matches[0];
  // --related-to is an explicit "related but distinct" decision, same as --dup-related.

  const recordDupReview = (
    disposition: "reuse_existing" | "create_related" | "create_new" | "dismiss" | "refused",
    taskId: string | null,
    chosen?: string
  ): void => {
    withMutationLock(() => {
      const db = getDb();
      // Oracle F5: the event is an advisory METRIC record; a failed write must not fail an intake
      // that already committed (the caller's retry would create a duplicate).
      try {
        insertEvent(db, "dup_review", taskId, {
          mode: noDupCheck ? "no_dup_check" : disposition === "refused" ? "gate" : reviewMode ? "review" : "explicit",
          matcher: DUP_MATCHER_VERSION,
          project, // Muse P1-2: dup-report --project filters on it
          // Oracle F12: --dup-reuse may name a candidate the open-only match never saw.
          candidates: Array.from(new Set([...matches.map((m) => m.id), ...(disposition === "reuse_existing" && chosen !== undefined ? [chosen] : [])])),
          scoreBucket: strongest ? scoreBucket(strongest.score) : null,
          disposition,
          ...(chosen !== undefined ? { chosen } : {}),
          ...(noDupCheck ? { noDupCheck: true } : {}),
        });
      } catch (error) {
        console.error(`Warning: could not record the dup_review event: ${error instanceof Error ? error.message : String(error)}`);
      } finally {
        db.close();
      }
    });
  };

  if (strongest && !explicit && relatedToId === undefined) {
    // Recorded against the strongest candidate so dup-report can show how often the gate fires.
    recordDupReview("refused", strongest.id);
    throw new DuplicateIntakeError(matches);
  }

  if (dupReuse !== undefined) {
    // Keep the caller's words: append them to the existing task instead of dropping them.
    runComment(dupReuse, `Duplicate intake reused this task. Title: ${title}. Description: ${description}`.replace(/\s+/g, " "), ctx);
    console.error(`Reusing existing ticket ${dupReuse}; title and description added as a comment, no new task created.`);
    recordDupReview("reuse_existing", dupReuse, dupReuse);
    return { reusedId: dupReuse, record: () => {} };
  }

  const relatedId = dupRelated ?? relatedToId;
  return {
    relatedId,
    // Records review-mode decisions, --no-dup-check opt-outs and any intake that met a medium/high
    // match; clean intakes (and --dup-new with nothing to override) record nothing.
    record: (taskId) => {
      if (reviewMode || noDupCheck || matches.length > 0) {
        recordDupReview(dupDismiss ? "dismiss" : relatedId !== undefined ? "create_related" : "create_new", taskId, relatedId);
      }
    },
  };
}
