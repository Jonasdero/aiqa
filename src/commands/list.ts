import { taskSummaries, type StoreReadFilters, type TaskSummary } from "../core/store";

// AIQA-0132: `aiqa list` hides closed (done/archived) tasks BY DEFAULT so agents listing work see
// actionable items only. Opt-outs, in order of precedence:
//  - `--status <s>`: explicit status always wins verbatim, so `--status done` / `--status archived`
//    keep returning closed tasks exactly as before (excludeClosed is then not applied at all);
//  - `--all` (opts.all): restores the old full listing across every status. `--status all` is
//    accepted as a synonym (Muse P2): the MCP surface already uses the `status: "all"` sentinel for
//    the same opt-in, and guessing it on the CLI silently returned [] before.
export function listTasks(filters: { status?: string; project?: string; all?: boolean } = {}): TaskSummary[] {
  const { status, project } = filters;
  const wantsAll = filters.all === true || status === "all";
  const explicitStatus = status === "all" ? undefined : status;
  const storeFilters: StoreReadFilters = { status: explicitStatus, project };
  if (!explicitStatus && !wantsAll) storeFilters.excludeClosed = true;
  return taskSummaries(storeFilters);
}
