import path from "node:path";
import { listEvidence } from "../core/evidence";
import { evidenceTaskDir } from "../core/paths";
import { taskExists, requireTaskId } from "../core/store";

// Thin CLI-facing wrapper around core/evidence.ts's listEvidence(), letting an agent audit which
// evidence files exist for a task without paging through `aiqa show <id>`'s full rendered body.
// Returns full filesystem paths (evidenceTaskDir(taskId) + filename) so the output is directly
// usable for opening/copying a file, matching what `aiqa attach` prints on save.
//
// Resolved through requireTaskId() up front -- this command doesn't route through
// loadTask/updateTask, so it owns its own alias resolution (see link.ts's comment). The evidence
// DIRECTORY is keyed by the canonical id (that's what attach.ts writes under), so resolving before
// building the path is what actually makes `aiqa evidence list <old-id>` find anything.
export function runEvidenceList(rawTaskId: string): string[] {
  const taskId = requireTaskId(rawTaskId);
  if (!taskExists(taskId)) throw new Error(`Task not found: ${rawTaskId}`);
  const dir = evidenceTaskDir(taskId);
  return listEvidence(taskId).map((filename) => path.join(dir, filename));
}
