export type PapercutSource = "claude" | "codex" | "human" | "hook";
export type PapercutCategory =
  | "tool-failure"
  | "documentation"
  | "setup"
  | "flaky-command"
  | "misleading-error"
  | "stale-cache"
  | "workflow";
export type PapercutStatus = "open" | "promoted" | "resolved" | "ignored";

export type Papercut = {
  id: string;
  createdAt: string;
  source: PapercutSource;
  model?: string;
  sessionId?: string;
  command?: string;
  category: PapercutCategory;
  message: string;
  suspectedCause?: string;
  status: PapercutStatus;
  aiqaTaskId?: string;
  project: string;
  resolution?: string;
  occurrences: number;
  lastSeenAt: string;
};

export const PAPERCUT_ID_PATTERN = /^PC-\d{4,}$/;

// Above this many *open* papercuts, surfaces (board topbar, CLI board output) show a small,
// non-blocking count so accumulating friction actually gets looked at instead of only surfacing
// via a manual `aiqa papercut digest` pull. Kept low and exported so every surface uses one
// definition of "too many to keep ignoring" instead of each picking its own number.
export const PAPERCUT_NUDGE_THRESHOLD = 5;

// Pure threshold check shared by every nudge surface (UI topbar, CLI board) — kept separate from
// rendering so each surface's "is this HTML count above threshold" logic is a one-line call
// instead of duplicating the `> PAPERCUT_NUDGE_THRESHOLD` comparison.
export function shouldNudgeOnPapercuts(openCount: number, threshold: number = PAPERCUT_NUDGE_THRESHOLD): boolean {
  return openCount > threshold;
}

// An open papercut older than this many days counts as stale: surfaces (CLI digest/list, web view)
// highlight it so old friction is not forgotten.
export const PAPERCUT_STALE_DAYS = 14;

// Whole days between createdAt and `now` (floored, never negative).
export function papercutAgeDays(p: Pick<Papercut, "createdAt">, now: Date = new Date()): number {
  return Math.max(0, Math.floor((now.getTime() - new Date(p.createdAt).getTime()) / 86_400_000));
}

export function isValidPapercutId(id: string): boolean {
  return PAPERCUT_ID_PATTERN.test(id);
}

export const PAPERCUT_CATEGORIES = [
  "tool-failure",
  "documentation",
  "setup",
  "flaky-command",
  "misleading-error",
  "stale-cache",
  "workflow",
] as const;

export function isValidPapercutCategory(category: string): category is PapercutCategory {
  return (PAPERCUT_CATEGORIES as readonly string[]).includes(category);
}

export const PAPERCUT_SOURCES = ["claude", "codex", "human", "hook"] as const;

export function isValidPapercutSource(source: string): source is PapercutSource {
  return (PAPERCUT_SOURCES as readonly string[]).includes(source);
}

export const PAPERCUT_STATUSES = ["open", "promoted", "resolved", "ignored"] as const;

export function isValidPapercutStatus(status: string): status is PapercutStatus {
  return (PAPERCUT_STATUSES as readonly string[]).includes(status);
}

const STATUS_HEADINGS: Record<PapercutStatus, string> = {
  open: "Open",
  promoted: "Promoted",
  resolved: "Resolved",
  ignored: "Ignored",
};

function renderEntry(p: Papercut): string[] {
  const lines: string[] = [];
  const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ");
  lines.push(`- **${p.id}**${p.occurrences > 1 ? ` (x${p.occurrences})` : ""} [${p.category}] ${oneLine(p.message)}`);
  if (p.suspectedCause) lines.push(`  - Suspected cause: ${oneLine(p.suspectedCause)}`);
  const sourceLabel = p.model ? `${p.source}/${p.model}` : p.source;
  lines.push(`  - Source: ${sourceLabel}`);
  lines.push(`  - Created: ${p.createdAt.slice(0, 10)}`);
  if (p.occurrences > 1) lines.push(`  - Last seen: ${p.lastSeenAt.slice(0, 10)}`);
  if (p.status === "promoted" && p.aiqaTaskId) lines.push(`  - Promoted to: ${p.aiqaTaskId}`);
  if ((p.status === "resolved" || p.status === "ignored") && p.resolution) {
    lines.push(`  - Resolution: ${oneLine(p.resolution)}`);
  }
  return lines;
}

export function renderPapercutsMarkdown(papercuts: Papercut[]): string {
  const lines: string[] = ["# Papercuts", ""];
  for (const status of PAPERCUT_STATUSES) {
    const inStatus = papercuts.filter((p) => p.status === status);
    if (inStatus.length === 0) continue;
    lines.push(`## ${STATUS_HEADINGS[status]}`, "");

    let toRender = inStatus;
    let trailer: string | null = null;
    if (status === "resolved" || status === "ignored") {
      const sorted = [...inStatus].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      toRender = sorted.slice(0, 30);
      if (inStatus.length > 30) {
        trailer = `…and ${inStatus.length - 30} more (run: aiqa papercut list --status ${status} --json)`;
      }
    }

    const projects = [...new Set(toRender.map((p) => p.project))].sort();
    for (const project of projects) {
      lines.push(`### ${project}`, "");
      for (const p of toRender.filter((x) => x.project === project)) {
        lines.push(...renderEntry(p), "");
      }
    }
    if (trailer) lines.push(trailer, "");
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
