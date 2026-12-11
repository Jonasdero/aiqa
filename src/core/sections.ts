// Shared, browser-safe section/checklist parsing for task body Markdown. Modeled on
// src/core/title.ts (no node:fs/node:path imports) so the browser UI bundle can import the exact
// same implementation as the server-side core/frontmatter.ts and core/store.ts. A `## Heading`
// section runs from its heading line through the line before the next `## ` heading (or end of
// body) — this is the ONE definition of that boundary; every scanner below builds on it.

// [start, end) line indices: lines[start] is the heading line itself, lines[end] is either the
// next "## " heading or one past the end of the array. Returns null if the heading is absent.
function headingRange(lines: string[], heading: string): { start: number; end: number } | null {
  const start = lines.findIndex((l) => l.trim() === heading.trim());
  if (start === -1) return null;
  let end = start + 1;
  while (end < lines.length && !lines[end].trim().startsWith("## ")) end++;
  return { start, end };
}

// Extracts a `## Heading` section (the heading line through the line before the next `## `
// heading, or end of body) as a raw array of lines, or null if the heading is absent.
export function extractSection(body: string, heading: string): string[] | null {
  const lines = body.split("\n");
  const range = headingRange(lines, heading);
  return range ? lines.slice(range.start, range.end) : null;
}

// Replaces the content lines of `heading`'s section, keeping the heading and the section's own
// trailing blank lines (so the gap before the next heading survives). A missing heading appends
// the section at the end (appendUnderHeading's fallback shape; not imported, frontmatter.ts
// re-exports this module).
export function replaceSection(body: string, heading: string, contentLines: string[]): string {
  const lines = body.split("\n");
  const range = headingRange(lines, heading);
  if (!range) return `${body}${body.endsWith("\n") ? "" : "\n"}\n${heading}\n${contentLines.join("\n")}\n`;
  let tail = range.end;
  while (tail > range.start + 1 && lines[tail - 1].trim() === "") tail--;
  lines.splice(range.start + 1, tail - range.start - 1, ...contentLines);
  return lines.join("\n");
}

// Splits a task body into ALL its `## Heading` sections at once, keyed by heading text (without
// the "## " prefix). Content lines only — the heading line itself is excluded, unlike
// extractSection. Read-only rendering (the web UI) wants every section in one pass; the
// single-heading scanners below want just one, so both live on their own rather than one being
// built awkwardly out of the other.
export function parseSections(body: string): Map<string, string[]> {
  const lines = body.split("\n");
  const sections = new Map<string, string[]>();
  let current: string | null = null;
  let buf: string[] = [];
  for (const line of lines) {
    if (line.trim().startsWith("## ")) {
      if (current !== null) sections.set(current, buf);
      current = line.trim().slice(3).trim();
      buf = [];
    } else if (current !== null) {
      buf.push(line);
    }
  }
  if (current !== null) sections.set(current, buf);
  return sections;
}

// The one checkbox-line pattern shared by parsing (read) and toggling (read + rewrite):
// group 1 = leading whitespace + "- [", group 2 = the state char, group 3 = "]" + inner
// whitespace, group 4 = the item's text (requires at least one non-space character, so an empty
// "- [ ]" with no criterion text is not counted as an item).
const CHECKBOX_LINE = /^(\s*-\s\[)( |x)(\]\s*)(\S.*)$/i;

export type ChecklistItem = { checked: boolean; text: string };

export function parseChecklist(lines: string[]): ChecklistItem[] {
  const items: ChecklistItem[] = [];
  for (const line of lines) {
    const m = line.match(CHECKBOX_LINE);
    if (m) items.push({ checked: m[2].toLowerCase() === "x", text: m[4] });
  }
  return items;
}

export function countChecklist(body: string, heading: string): { total: number; checked: number } {
  const section = extractSection(body, heading);
  if (!section) return { total: 0, checked: 0 };
  const items = parseChecklist(section.slice(1)); // drop the heading line itself
  return { total: items.length, checked: items.filter((i) => i.checked).length };
}

// Flips the `index`-th checklist item (0-based, in document order) under `heading` between
// "- [ ]" and "- [x]". Throws if the heading or that index doesn't exist, so a stale UI/CLI
// call fails loudly instead of silently no-op'ing.
export function toggleChecklistItem(body: string, heading: string, index: number): string {
  const lines = body.split("\n");
  const range = headingRange(lines, heading);
  if (!range) throw new Error(`Heading not found: ${heading}`);
  let seen = 0;
  for (let i = range.start + 1; i < range.end; i++) {
    const m = lines[i].match(CHECKBOX_LINE);
    if (!m) continue;
    if (seen === index) {
      const flipped = m[2].toLowerCase() === "x" ? " " : "x";
      lines[i] = `${m[1]}${flipped}${m[3]}${m[4]}`;
      return lines.join("\n");
    }
    seen++;
  }
  throw new Error(`Checklist index ${index} out of range under ${heading}`);
}

export function latestTestResult(body: string): string | null {
  const section = extractSection(body, "## Test Result");
  if (!section) return null;
  for (let i = 1; i < section.length; i++) {
    const match = section[i].match(/^Result:\s*(\w+)/i);
    if (match) return match[1].toLowerCase();
  }
  return null;
}

// A `## Comments` / `## History` / `## Regression` / `## Evidence` section's body lines are bullet
// entries of the form "- <ts>: <text>" or "- <text>". Split the leading ISO timestamp off when
// present so the timeline can render it in muted mono, matching the GitHub-issue-style reference.
// A stored comment's text may itself contain embedded newlines (the injection guard only forbids
// individual lines starting with "##"/"---"/"- ", it does not forbid multi-line prose) — those
// extra physical lines land in the Markdown body as bare continuation lines right after their
// bullet, not as their own "- " entries. Fold them back onto the preceding item's text (joined
// with "\n") so multi-line comments round-trip instead of silently losing their second+ lines.
export function parseBulletLines(lines: string[]): { ts: string; text: string }[] {
  const out: { ts: string; text: string }[] = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") continue;
    if (line.startsWith("- ")) {
      const rest = line.slice(2);
      const m = rest.match(/^(\d{4}-\d{2}-\d{2}T[\d:.]+Z):\s*(.*)$/);
      if (m) out.push({ ts: m[1], text: m[2] });
      else out.push({ ts: "", text: rest });
    } else if (out.length > 0) {
      out[out.length - 1].text += `\n${raw}`;
    }
  }
  return out;
}
