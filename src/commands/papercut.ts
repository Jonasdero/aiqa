import type { RequestContext } from "../core/context";
import { assertNoMarkdownInjection, assertSingleLine } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import {
  isValidPapercutCategory,
  isValidPapercutSource,
  PAPERCUT_CATEGORIES,
  PAPERCUT_SOURCES,
  PAPERCUT_STALE_DAYS,
  papercutAgeDays,
  type Papercut,
} from "../core/papercut";
import { createPapercut, loadPapercut, promotePapercut, queryPapercuts, updatePapercutStatus } from "../core/store";
import { buildTaskBody, DEFAULT_PRIORITY, nowIso, type TaskData } from "../core/task";

export function runPapercutAdd(flags: Record<string, string | boolean>): string {
  const category = typeof flags.category === "string" ? flags.category : "";
  if (!isValidPapercutCategory(category)) {
    throw new Error(`--category must be one of: ${PAPERCUT_CATEGORIES.join(", ")}`);
  }
  const message = flags.message;
  if (typeof message !== "string" || !message.trim()) throw new Error("--message is required");

  const source = typeof flags.source === "string" ? flags.source : "human";
  if (!isValidPapercutSource(source)) {
    throw new Error(`--source must be one of: ${PAPERCUT_SOURCES.join(", ")}`);
  }

  if (typeof flags.project !== "string" || !flags.project.trim()) throw new Error("--project is required");
  const project = flags.project;
  const model = typeof flags.model === "string" ? flags.model : undefined;
  const sessionId = typeof flags["session-id"] === "string" ? flags["session-id"] : undefined;
  const command = typeof flags.command === "string" ? flags.command : undefined;
  const suspectedCause = typeof flags["suspected-cause"] === "string" ? flags["suspected-cause"] : undefined;

  assertSingleLine(message, "--message");
  if (suspectedCause !== undefined) assertSingleLine(suspectedCause, "--suspected-cause");
  assertSingleLine(project, "--project");
  assertSingleLine(category, "--category");
  assertSingleLine(source, "--source");
  if (model !== undefined) assertSingleLine(model, "--model");
  if (sessionId !== undefined) assertSingleLine(sessionId, "--session-id");
  if (command !== undefined) assertSingleLine(command, "--command");

  return withMutationLock(() =>
    createPapercut({ source, model, sessionId, command, category, message, suspectedCause, project })
  );
}

export function runPapercutList(
  filter: { status?: string; project?: string; category?: string; olderThanDays?: number } = {},
  now: Date = new Date(),
): Papercut[] {
  const { category, olderThanDays, ...dbFilter } = filter;
  return queryPapercuts(dbFilter).filter(
    (p) =>
      (category === undefined || p.category === category) &&
      (olderThanDays === undefined || papercutAgeDays(p, now) > olderThanDays),
  );
}

// One text line per papercut, shared by `papercut list`: id, status, age, project, category, count, message.
export function formatPapercutLine(p: Papercut, now: Date = new Date()): string {
  const count = p.occurrences > 1 ? ` x${p.occurrences}` : "";
  return `${p.id} [${p.status}] ${papercutAgeDays(p, now)}d ${p.project} ${p.category}${count} ${p.message}`;
}

function requireOpen(id: string): Papercut {
  const papercut = loadPapercut(id);
  if (papercut.status !== "open") {
    throw new Error(`Papercut ${id} is not open (status: ${papercut.status})`);
  }
  return papercut;
}

export function runPapercutResolve(id: string, reason?: string, ctx?: RequestContext): void {
  withMutationLock(() => {
    requireOpen(id);
    if (reason !== undefined) assertSingleLine(reason, "--reason");
    updatePapercutStatus(id, "resolved", { resolution: reason, ctx });
  });
}

export function runPapercutIgnore(id: string, reason?: string, ctx?: RequestContext): void {
  withMutationLock(() => {
    requireOpen(id);
    if (reason !== undefined) assertSingleLine(reason, "--reason");
    updatePapercutStatus(id, "ignored", { resolution: reason, ctx });
  });
}

function deriveTitle(message: string): string {
  // Defense in depth: --message is already enforced single-line by assertSingleLine, but normalize
  // whitespace before truncating anyway.
  const normalized = message.replace(/\s+/g, " ").trim();
  return normalized.length > 60 ? `${normalized.slice(0, 60)}…` : normalized;
}

export function runPapercutPromote(id: string, opts: { type?: "bug" | "feature"; title?: string } = {}, ctx?: RequestContext): string {
  return withMutationLock(() => {
    const papercut = requireOpen(id);
    const title = opts.title ?? deriveTitle(papercut.message);
    const descriptionLines = [papercut.message];
    if (papercut.suspectedCause) descriptionLines.push(`Suspected cause: ${papercut.suspectedCause}`);
    descriptionLines.push(`Promoted from papercut ${id}.`);
    const description = descriptionLines.join("\n\n");
    assertSingleLine(title, "--title");
    assertNoMarkdownInjection(description, "--description");
    const type = opts.type ?? "bug";
    const timestamp = nowIso();
    const fields: Omit<TaskData, "id"> = {
      type, project: papercut.project, status: "backlog", risk: "medium", priority: DEFAULT_PRIORITY,
      repo: "", branch: "", commit: "", pr: "", linear_id: "", github_issue: "",
      regression_required: "false", created_at: timestamp, updated_at: timestamp,
    };
    const body = buildTaskBody({ ...fields, id: "" } as TaskData, title, description);
    return promotePapercut(id, fields, body, { type, project: papercut.project }, ctx);
  });
}

export function runPapercutDigest(filter: { project?: string } = {}, now: Date = new Date()): string {
  const open = queryPapercuts({ status: "open", project: filter.project });
  if (open.length === 0) return "0 open papercuts — nothing to review.";
  const byCategory = new Map<string, number>();
  const byProject = new Map<string, number>();
  for (const p of open) {
    byCategory.set(p.category, (byCategory.get(p.category) ?? 0) + 1);
    byProject.set(p.project, (byProject.get(p.project) ?? 0) + 1);
  }
  const isStale = (p: Papercut) => papercutAgeDays(p, now) > PAPERCUT_STALE_DAYS;
  const stale = open.filter(isStale).sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const fresh = open
    .filter((p) => !isStale(p))
    .sort((a, b) => b.occurrences - a.occurrences || a.createdAt.localeCompare(b.createdAt));
  const lines: string[] = [`${open.length} open papercut(s), ${stale.length} stale (> ${PAPERCUT_STALE_DAYS}d)`, ""];
  lines.push("By category:");
  for (const [category, count] of [...byCategory.entries()].sort()) lines.push(`  ${category}: ${count}`);
  lines.push("", "By project:");
  for (const [project, count] of [...byProject.entries()].sort()) lines.push(`  ${project}: ${count}`);
  lines.push("", "Open papercuts (stale first, oldest first):");
  for (const p of [...stale, ...fresh]) {
    lines.push(`  ${p.id} [${p.category}] ${papercutAgeDays(p, now)}d (x${p.occurrences}, last seen ${p.lastSeenAt.slice(0, 10)}) ${p.project} ${p.message}`);
  }
  return lines.join("\n");
}
