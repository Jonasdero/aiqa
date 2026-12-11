// Section/checklist scanning (countChecklist, latestTestResult, toggleChecklistItem) lives in the
// shared, browser-safe core/sections.ts module — re-exported here so existing callers/tests don't
// need to change their import path.
export { countChecklist, latestTestResult, toggleChecklistItem } from "./sections";

export function parseFrontmatter(raw: string): { data: Record<string, string>; body: string } {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: raw };
  const [, frontmatterBlock, body] = match;
  const data: Record<string, string> = {};
  for (const line of frontmatterBlock.split("\n")) {
    if (!line.trim()) continue;
    const colonIndex = line.indexOf(":");
    if (colonIndex === -1) continue;
    const key = line.slice(0, colonIndex).trim();
    const value = line.slice(colonIndex + 1).trim();
    data[key] = value;
  }
  return { data, body };
}

export function serializeFrontmatter(data: Record<string, string>, body: string): string {
  const lines = Object.entries(data).map(([key, value]) => `${key}: ${value}`);
  return `---\n${lines.join("\n")}\n---\n${body}`;
}

export function assertNoMarkdownInjection(
  text: string,
  fieldName: string,
  opts: { rejectBullets?: boolean } = {}
): void {
  for (const line of text.split(/\r\n|\n|\r/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("##") || trimmed === "---") {
      throw new Error(`${fieldName} cannot contain markdown headings (##) or frontmatter fences (---)`);
    }
    if (opts.rejectBullets && /^-\s/.test(trimmed)) {
      throw new Error(`${fieldName} cannot contain a line starting with "- " (forges a list entry)`);
    }
  }
}

export function assertSingleLine(text: string, fieldName: string): void {
  if (text.includes("\n") || text.includes("\r")) {
    throw new Error(`${fieldName} cannot contain multiple lines`);
  }
}

export function appendUnderHeading(body: string, heading: string, content: string | string[]): string {
  const linesToInsert = Array.isArray(content) ? content : [content];
  const lines = body.split("\n");
  const headingIndex = lines.findIndex((l) => l.trim() === heading.trim());
  if (headingIndex === -1) {
    const suffix = body.endsWith("\n") ? "" : "\n";
    return `${body}${suffix}\n${heading}\n${linesToInsert.join("\n")}\n`;
  }
  let insertAt = headingIndex + 1;
  while (insertAt < lines.length && lines[insertAt].trim() === "") insertAt++;
  lines.splice(insertAt, 0, ...linesToInsert);
  return lines.join("\n");
}

