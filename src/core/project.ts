// Per-project execution profile: repo path, default branch, and the verify commands (test/typecheck/
// build) an agent working across many unrelated projects in one shared aiqa workspace can look up
// instead of re-deriving them each time. Keyed on `project`, the same free-text field already used on
// tasks (src/core/task.ts) — deliberately not a separate config file, so the SQLite DB stays the one
// source of truth (see src/core/db.ts's project_profiles table).
export type ProjectProfile = {
  project: string;
  repo: string;
  branch: string;
  testCmd: string;
  typecheckCmd: string;
  buildCmd: string;
  defaultRisk: string;
  // Per-project ticket-id prefix (e.g. "TAIL" -> TAIL-0001), migration 009. Null/empty means
  // "use the QA default" -- see resolveTaskPrefix in store.ts.
  prefix: string | null;
  // GitHub Issues sync (migration 012). githubRepo null = sync off; githubSince is the opt-in
  // instant (nothing older is sent or imported); githubCursor is the start of the last clean run.
  githubRepo: string | null;
  githubSince: string | null;
  githubCursor: string | null;
  createdAt: string;
  updatedAt: string;
};

// Every id prefix already handed out to a non-task-id entity elsewhere in this codebase (see
// store.ts/outbox.ts/reviews.ts/principals.ts/task-links.ts/leases.ts's own `${PREFIX}-...`
// template literals). A project's --prefix must never collide with one of these, or a project's
// tasks would become indistinguishable from e.g. review or lease ids that share the same prefix.
export const RESERVED_TASK_PREFIXES = [
  "QA", "PC", "OUT", "REV", "PRIN", "PTOK", "LINK", "LEASE", "AT", "REG", "VR",
] as const;

export function formatProjectProfile(profile: ProjectProfile): string {
  const lines = [
    `Project: ${profile.project}`,
    `Repo: ${profile.repo || "(unset)"}`,
    `Branch: ${profile.branch || "(unset)"}`,
    `Test: ${profile.testCmd || "(unset)"}`,
    `Typecheck: ${profile.typecheckCmd || "(unset)"}`,
    `Build: ${profile.buildCmd || "(unset)"}`,
    `Default risk: ${profile.defaultRisk || "(unset)"}`,
    `Prefix: ${profile.prefix || "(unset)"}`,
    `GitHub: ${profile.githubRepo ? `${profile.githubRepo} (since ${profile.githubSince})` : "(off)"}`,
    `Created: ${profile.createdAt}`,
    `Updated: ${profile.updatedAt}`,
  ];
  return lines.join("\n");
}
