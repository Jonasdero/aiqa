import { assertSingleLine } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { getTaskScope, setTaskScope, type TaskScope } from "../core/store";

// Comma-separated --files/--glob values, trimmed and with blanks dropped -- same shape as the
// project profile's other free-text flags (src/commands/project.ts), just split on "," since a
// single flag needs to carry a list here.
function splitList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// `aiqa scope set <id> --files "a.ts,b.ts" --glob "src/foo/**"`: persists (or overlays onto an
// existing) change-scope manifest for the task. At least one of --files/--glob is required --
// setting scope with neither would create a manifest that flags every changed file as out-of-scope,
// which is never what's intended. --baseline lets a caller pin the comparison commit explicitly;
// otherwise setTaskScope (src/core/store.ts) captures the resolved repo's current HEAD the first
// time scope is set for this task.
export function runScopeSet(id: string, flags: Record<string, string | boolean>): TaskScope {
  if (!id || !id.trim()) throw new Error("Task id is required");

  const filesRaw = typeof flags.files === "string" ? flags.files : undefined;
  const globRaw =
    typeof flags.glob === "string" ? flags.glob : typeof flags.globs === "string" ? flags.globs : undefined;
  const baseline = typeof flags.baseline === "string" ? flags.baseline : undefined;

  if (filesRaw === undefined && globRaw === undefined) {
    throw new Error("aiqa scope set requires at least one of --files, --glob");
  }

  const files = filesRaw !== undefined ? splitList(filesRaw) : undefined;
  const globs = globRaw !== undefined ? splitList(globRaw) : undefined;

  if (files) for (const f of files) assertSingleLine(f, "--files entry");
  if (globs) for (const g of globs) assertSingleLine(g, "--glob entry");
  if (baseline !== undefined) assertSingleLine(baseline, "--baseline");

  return withMutationLock(() => setTaskScope(id, { files, globs, baselineCommit: baseline }));
}

export function runScopeShow(id: string): TaskScope {
  if (!id || !id.trim()) throw new Error("Task id is required");
  const scope = getTaskScope(id);
  if (!scope) throw new Error(`No scope manifest set for ${id}`);
  return scope;
}

export function formatTaskScope(scope: TaskScope): string {
  return [
    `Task: ${scope.taskId}`,
    `Files: ${scope.files.length ? scope.files.join(", ") : "(none)"}`,
    `Globs: ${scope.globs.length ? scope.globs.join(", ") : "(none)"}`,
    `Baseline repo: ${scope.baselineRepo || "(unresolved)"}`,
    `Baseline commit: ${scope.baselineCommit || "(none)"}`,
    `Created: ${scope.createdAt}`,
    `Updated: ${scope.updatedAt}`,
  ].join("\n");
}
