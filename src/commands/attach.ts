import fs from "node:fs";
import type { RequestContext } from "../core/context";
import { defaultReadClipboardPng } from "../core/clipboard";
import { isPngBuffer, saveEvidencePng } from "../core/evidence";
import { appendUnderHeading, assertNoMarkdownInjection, assertSingleLine } from "../core/frontmatter";
import { withMutationLock } from "../core/lock";
import { loadTask, requireTaskId, taskExists, updateTask } from "../core/store";
import { nowIso } from "../core/task";
import { redactString } from "../core/redact";

// Shared save+link+updateTask tail, reused by both the CLI (`runAttach`) and the web API so there is
// exactly one place that acquires withMutationLock for an evidence write (never nest this inside
// another withMutationLock call — the lock is a plain non-reentrant exclusive file lock).
export function attachEvidencePng(id: string, png: Buffer, caption?: string, ctx?: RequestContext): string {
  const safeCaption = typeof caption === "string" ? redactString(caption) : undefined;
  if (typeof safeCaption === "string") {
    assertSingleLine(safeCaption, "--caption");
    assertNoMarkdownInjection(safeCaption, "--caption");
  }
  if (!isPngBuffer(png)) throw new Error("Not a valid PNG image");
  return withMutationLock(() => {
    // Resolve once, up front: the evidence directory is keyed by the canonical id (see
    // evidence.ts's runEvidenceList comment), so an alias/legacy id must not reach
    // saveEvidencePng or updateTask raw -- otherwise the PNG lands under the wrong directory,
    // unreachable via the canonical id and never cleaned up on task delete.
    const taskId = requireTaskId(id);
    const { data, body } = loadTask(taskId);
    const savedPath = saveEvidencePng(taskId, png);
    const captionSuffix = safeCaption ? ` | ${safeCaption}` : "";
    const updatedBody = appendUnderHeading(body, "## Evidence", `- ${nowIso()}: ${savedPath}${captionSuffix}`);
    try {
      updateTask(taskId, data, updatedBody, "attach", { path: savedPath }, { ctx });
    } catch (error) {
      try {
        fs.unlinkSync(savedPath);
      } catch {
        // Cleanup best-effort only; the original error below is what matters.
      }
      throw error;
    }
    return savedPath;
  });
}

export function runAttach(
  id: string,
  opts: { caption?: string; file?: string },
  readClipboardPng: () => Buffer | null = defaultReadClipboardPng
): string {
  if (typeof opts.caption === "string") assertSingleLine(opts.caption, "--caption");
  if (!taskExists(id)) throw new Error(`Task not found: ${id}`);

  let png: Buffer | null;
  if (opts.file) {
    try {
      png = fs.readFileSync(opts.file);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read --file ${opts.file}: ${message}`, { cause: error });
    }
  } else {
    try {
      png = readClipboardPng();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read clipboard: ${message}`, { cause: error });
    }
  }
  if (!png || !isPngBuffer(png)) {
    throw new Error(opts.file ? "--file does not contain a PNG image" : "Clipboard does not contain an image");
  }

  return attachEvidencePng(id, png, opts.caption);
}
