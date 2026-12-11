import { assertSingleLine } from "../core/frontmatter";
import { withFileLock, withMutationLock } from "../core/lock";
import { githubSyncLockPath, SYNC_BUSY } from "../core/paths";
import { getDb } from "../core/db";
import { formatProjectProfile, type ProjectProfile } from "../core/project";
import { loadProjectProfile, upsertProjectProfile } from "../core/store";
import { isValidRisk, RISK_LEVELS } from "../core/task";

// Task 5 (prefix-integrity hardening): format/reserved-list/uniqueness validation moved into
// store.ts's upsertProjectProfile -- the one write path any future auto-derivation would also go
// through -- so this command module no longer duplicates it. --prefix's only remaining CLI-layer
// check is the generic assertSingleLine every other flag already gets, below.

// `off` or owner/repo. Rejects "."/".." segments so the value is always a plain two-part GitHub name.
function assertValidGithubRepo(value: string): void {
  assertSingleLine(value, "--github");
  if (value === "off") return;
  const ok = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(value) && value.split("/").every((s) => s !== "." && s !== ".." && !s.startsWith("-"));
  if (!ok) throw new Error("--github must be owner/repo or off");
}

export function runProjectSet(project: string, flags: Record<string, string | boolean>): ProjectProfile {
  if (!project.trim()) throw new Error("Project name is required");
  assertSingleLine(project, "project");

  const repo = typeof flags.repo === "string" ? flags.repo : undefined;
  const branch = typeof flags.branch === "string" ? flags.branch : undefined;
  const testCmd = typeof flags["test-cmd"] === "string" ? flags["test-cmd"] : undefined;
  const typecheckCmd = typeof flags["typecheck-cmd"] === "string" ? flags["typecheck-cmd"] : undefined;
  const buildCmd = typeof flags["build-cmd"] === "string" ? flags["build-cmd"] : undefined;
  const defaultRisk = typeof flags["default-risk"] === "string" ? flags["default-risk"] : undefined;
  const prefix = typeof flags.prefix === "string" ? flags.prefix : undefined;
  const github = typeof flags.github === "string" ? flags.github : undefined;

  if (repo !== undefined) assertSingleLine(repo, "--repo");
  if (branch !== undefined) assertSingleLine(branch, "--branch");
  if (testCmd !== undefined) assertSingleLine(testCmd, "--test-cmd");
  if (typecheckCmd !== undefined) assertSingleLine(typecheckCmd, "--typecheck-cmd");
  if (buildCmd !== undefined) assertSingleLine(buildCmd, "--build-cmd");
  if (defaultRisk !== undefined) {
    assertSingleLine(defaultRisk, "--default-risk");
    if (!isValidRisk(defaultRisk)) throw new Error(`--default-risk must be one of: ${RISK_LEVELS.join(", ")}`);
  }
  if (prefix !== undefined) assertSingleLine(prefix, "--prefix");
  if (github !== undefined) assertValidGithubRepo(github);

  if (
    repo === undefined &&
    branch === undefined &&
    testCmd === undefined &&
    typecheckCmd === undefined &&
    buildCmd === undefined &&
    defaultRisk === undefined &&
    prefix === undefined &&
    github === undefined
  ) {
    throw new Error(
      "aiqa project set requires at least one of --repo, --branch, --test-cmd, --typecheck-cmd, --build-cmd, --default-risk, --prefix, --github"
    );
  }

  // A repo switch or opt-out must not land in the middle of a running sync: same lock order as the sync.
  const write = () => withMutationLock(() => upsertProjectProfile(project, { repo, branch, testCmd, typecheckCmd, buildCmd, defaultRisk, prefix, githubRepo: github === undefined ? undefined : github === "off" ? null : github }));
  return github === undefined ? write() : withFileLock(githubSyncLockPath(), write, "the github sync lock", SYNC_BUSY);
}

export function runProjectShow(project: string): ProjectProfile {
  if (!project.trim()) throw new Error("Project name is required");
  const profile = loadProjectProfile(project);
  if (!profile) throw new Error(`No project profile found for: ${project}`);
  return profile;
}

export function runProjectList(): string[] {
  const db = getDb();
  try {
    const rows = db.query("SELECT project FROM project_profiles UNION SELECT project FROM tasks ORDER BY project").all() as Array<{ project: string }>;
    return rows.map((row) => row.project);
  } finally {
    db.close();
  }
}

export function formatProjectShow(profile: ProjectProfile): string {
  return formatProjectProfile(profile);
}
