import { withMutationLock } from "../core/lock";
import { importFromMarkdown } from "../core/store";
export function runImport(target: string): void {
  if (target !== "markdown") throw new Error(`Unknown import target: ${target}`);
  const c = withMutationLock(() => importFromMarkdown());
  console.log(`Imported ${c.updated} task(s) from markdown; skipped ${c.skipped} unknown id(s).`);
}
