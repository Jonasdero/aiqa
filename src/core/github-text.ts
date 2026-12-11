// Text rules of the GitHub sync: what may leave the machine, what may come in, and the markers
// aiqa leaves on GitHub. Pure functions, no I/O.
import { sha256Hex } from "./crypto";
import { redactString } from "./redact";
import { extractSection } from "./sections";
import { scrubHomePaths } from "./gh";

export const MARKER = "<!-- aiqa:";
const FOOTER_RE = /(?:\n*---\n)?Tracked in aiqa as ([A-Z]{2,8}-\d{4,})\s*$/;

export const norm = (s: string) => s.replace(/\r\n?/g, "\n").trim();
export const h = (s: string) => sha256Hex(norm(s));
export const oneLine = (s: string) => norm(s).replace(/\s*\n\s*/g, " ");
// Remote bodies may come back with CRLF, so the footer is matched on the normalized text.
export const footerId = (body: string | null) => FOOTER_RE.exec(norm(body ?? ""))?.[1];
export const stripFooter = (body: string | null) => norm(norm(body ?? "").replace(FOOTER_RE, ""));
export const footer = (taskId: string) => `\n\n---\nTracked in aiqa as ${taskId}`;

// Everything that leaves the machine: secrets, home paths and emails removed, mentions and
// cross-references neutralised, size-capped.
export function toIssueText(s: string): string {
  let t = scrubHomePaths(redactString(s)).replace(/[^\s@<>()[\]]+@[^\s@<>()[\]]+\.[A-Za-z]{2,}/g, "[email]");
  t = t.replace(/(^|[^\w`])@([A-Za-z0-9][\w-]*(?:\/[\w-]+)?)/g, "$1`@$2`"); // no live mentions
  t = t.replace(/(^|[^\w`&/])#(\d+)\b/g, "$1`#$2`"); // no cross-references
  if (t.length > 60_000) t = `${t.slice(0, 60_000)}\n…(truncated)`;
  return t;
}
// GitHub rejects titles over 256 characters; the full title stays in the aiqa task.
export function clipTitle(s: string): string {
  const chars = [...s];
  return chars.length > 256 ? `${chars.slice(0, 255).join("")}…` : s;
}

// Everything that comes in. Comments: a remote line can never forge a heading, a fence or a bullet.
export function fromIssueText(s: string): string {
  return norm(s).split("\n").map((l) => (/^\s*(#|---|- )/.test(l) ? `\\${l}` : l)).join("\n");
}
// Context keeps the colleague's lists and sub-headings; only lines that would start a section are escaped.
export function fromIssueContext(s: string): string {
  return norm(s).split("\n").map((l) => (/^\s*#{1,2}(\s|$)/.test(l) ? `\\${l}` : l)).join("\n");
}

export function parseIssueRef(s: string): { repo: string; number: number } | null {
  const m = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9]\d*)$/.exec(s);
  return m ? { repo: m[1], number: Number(m[2]) } : null;
}
export const issueRef = (repo: string, n: number) => `${repo}#${n}`;

export const fence = (text: string) => "`".repeat(Math.max(3, ...(text.match(/`+/g) ?? []).map((m) => m.length + 1)));
// A local comment's durable identity: timestamp, text, and its ordinal among comments with the same
// timestamp and text (so identical twins stay distinct).
export const commentId = (c: { ts: string; text: string }, ordinal = 0) => sha256Hex(`${c.ts}\n${c.text}\n${ordinal}`).slice(0, 12);
// A pulled comment is recorded only as a structured bullet header inside `## Comments`, so quoted text
// anywhere else (Context, another comment) cannot fake it.
export function hasPulled(body: string, ghCommentId: number): boolean {
  const section = (extractSection(body, "## Comments") ?? []).join("\n");
  return new RegExp(`^- \\S+: \\[gh @\\S+ #${ghCommentId}\\] `, "m").test(section);
}

// aiqa's own comment markers are the entire final line of the comment (not quoted, not indented). Anything else (a quote, a marker
// in the middle of a text) is just text.
const OWN_MARKER = /(?:^|\n)(<!-- aiqa:(?:comment [A-Z]{2,8}-\d{4,}@\d{4}-\d{2}-\d{2}T[\d:.]+Z:[0-9a-f]{12}|conflict [A-Z]{2,8}-\d{4,} \S+ (?:title|body) [0-9a-f]{12}) -->)$/;
export const ownMarker = (body: string): string | null => OWN_MARKER.exec(norm(body))?.[1] ?? null;
