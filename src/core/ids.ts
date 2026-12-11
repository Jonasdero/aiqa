import fs from "node:fs";
import path from "node:path";

function highestExisting(dir: string, prefix: string, extension: string): number {
  const escapedExtension = extension.replace(/\./g, "\\.");
  const pattern = new RegExp(`^${prefix}-(\\d+)${escapedExtension}$`);
  let max = 0;
  for (const entry of fs.readdirSync(dir)) {
    const match = entry.match(pattern);
    if (!match) continue;
    const n = parseInt(match[1], 10);
    if (n > max) max = n;
  }
  return max;
}

export function reserveNextPath(
  dir: string,
  prefix: string,
  extension: string,
  buildContent: (id: string) => string | Uint8Array
): { id: string; filePath: string } {
  fs.mkdirSync(dir, { recursive: true });
  for (let n = highestExisting(dir, prefix, extension) + 1; ; n++) {
    const id = `${prefix}-${String(n).padStart(4, "0")}`;
    const filePath = path.join(dir, `${id}${extension}`);
    try {
      fs.writeFileSync(filePath, buildContent(id), { flag: "wx" });
      return { id, filePath };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw err;
    }
  }
}

export function nextId(dir: string, prefix: string, buildContent: (id: string) => string): string {
  return reserveNextPath(dir, prefix, ".md", buildContent).id;
}
