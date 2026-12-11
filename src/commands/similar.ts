import { findSimilarOpenTasksDetailed, type DetailedSimilarMatch } from "../core/store";
import { isClosedStatus } from "../core/status";

// AIQA-0136: structured duplicate preflight. Wraps the v2 matcher (store.ts
// findSimilarOpenTasksDetailed) in a read-only command plus the shared shapes used by
// `aiqa new`'s action block, the MCP `aiqa_task_similar` tool and the create-response
// possibleDuplicates field. Every consumer here is read-only: nothing in this module writes.

export const DUP_MATCHER_VERSION = 2;

// A coarse bucket over the 0-100 score so dup_review events can be aggregated without
// re-running the matcher: high (>=60) is a strong signal, low (<30) is weak evidence.
export function scoreBucket(score: number): "high" | "medium" | "low" {
  if (score >= 60) return "high";
  if (score >= 30) return "medium";
  return "low";
}

export type SuggestedAction = string;

// Derived from the CANDIDATE's status (AIQA-0136): an open candidate is work you can inspect and
// continue; a closed/candidate that already shipped is completed work you might have re-filed —
// link to it or reopen it if this really is a distinct regression.
export function suggestedActionFor(status: string, candidateId: string): SuggestedAction {
  if (isClosedStatus(status)) {
    return `completed; consider aiqa new --related-to ${candidateId} or reopen if this is a distinct regression`;
  }
  return `inspect/reuse candidate ${candidateId} (aiqa show ${candidateId}) before filing; ` +
    `if a manual test failed on it, add evidence there instead of re-filing`;
}

// Thrown by the intake gate (commands/new.ts) when a medium/high match meets an intake with no
// explicit disposition. Surfaces as HTTP 409 / MCP error; the message carries the candidates and
// the exact choices, so callers that only see the text can still act.
export class DuplicateIntakeError extends Error {
  readonly code = "duplicate_candidates";
  readonly candidates: SimilarCandidate[];
  constructor(matches: DetailedSimilarMatch[]) {
    const candidates = matches.map(toSimilarCandidate);
    super(
      "Possible duplicate; nothing was created.\n" +
        matches.map((m) => `  ${m.id} [${m.status}] "${m.title}" (score ${m.score}, ${scoreBucket(m.score)})`).join("\n") +
        "\nChoose one and re-run (API/MCP fields: dupReuse, dupRelated, dupNew):\n" +
        `  --dup-reuse ${matches[0].id}    append your title and description as a comment on the existing task\n` +
        `  --dup-related ${matches[0].id}  create a new task linked as related\n` +
        "  --dup-new                create a new task (distinct work)\n" +
        "Batch intake: --no-dup-check (API/MCP: noDupCheck)."
    );
    this.candidates = candidates;
  }
}

export type SimilarCandidate = {
  candidateId: string;
  title: string;
  status: string;
  score: number;
  matchedEvidence: { title: string[]; description: string[] };
  suggestedAction: SuggestedAction;
};

export function toSimilarCandidate(m: DetailedSimilarMatch): SimilarCandidate {
  return {
    candidateId: m.id,
    title: m.title,
    status: m.status,
    score: m.score,
    matchedEvidence: m.evidence,
    suggestedAction: suggestedActionFor(m.status, m.id),
  };
}

export type SimilarResult = { candidates: SimilarCandidate[] };

export function similarPreview(
  project: string,
  title: string,
  description: string,
  opts: { excludeId?: string; limit?: number } = {}
): SimilarResult {
  // Closed-inclusive BY DESIGN (AIQA-0136): the preflight's whole point includes catching
  // re-files of completed work, so the closed branch of suggestedActionFor is reachable.
  // (The `aiqa new` warning path stays open-only via findSimilarOpenTasksDetailed's default.)
  return {
    candidates: findSimilarOpenTasksDetailed(title, description, {
      project,
      excludeId: opts.excludeId,
      limit: opts.limit,
      includeClosed: true,
    }).map(toSimilarCandidate),
  };
}

export function runSimilar(opts: { project?: string; title?: string; description?: string; json?: boolean }): void {
  if (typeof opts.project !== "string" || !opts.project.trim()) throw new Error("--project is required");
  if (typeof opts.title !== "string" || !opts.title.trim()) throw new Error("--title is required");
  const result = similarPreview(opts.project, opts.title, typeof opts.description === "string" ? opts.description : "");
  if (opts.json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (result.candidates.length === 0) {
    console.log("No similar tasks.");
    return;
  }
  // Muse P3-2 (round 1): the preview is closed-inclusive BY DESIGN (the "recently completed"
  // suggestion needs closed candidates) — the old "open tasks" wording lied about the corpus.
  // Oracle NEW-1 (round 2): no "recently" qualifier either — there is no closure-date cutoff,
  // a task archived ages ago can legitimately appear; say exactly what the corpus is.
  console.log(`Similar open and closed tasks in ${opts.project}:`);
  for (const c of result.candidates) {
    console.log(`  ${c.candidateId} [${c.status}] "${c.title}" (score ${c.score}) — ${c.suggestedAction}`);
  }
}
