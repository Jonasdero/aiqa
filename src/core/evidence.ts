import fs from "node:fs";
import { reserveNextPath } from "./ids";
import { evidenceTaskDir } from "./paths";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export function isPngBuffer(png: Buffer): boolean {
  return png.length >= PNG_SIGNATURE.length && png.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

export function saveEvidencePng(taskId: string, png: Buffer): string {
  return reserveNextPath(evidenceTaskDir(taskId), "evidence", ".png", () => png).filePath;
}

export function listEvidence(taskId: string): string[] {
  const dir = evidenceTaskDir(taskId);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith(".png")).sort();
}
