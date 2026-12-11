// Change-scope manifests (QA-0058): a task can optionally declare the files/globs it expects to
// touch (`aiqa scope set <id> --files ... --glob ...`). This module is the pure, DB-free half of
// that feature -- glob matching and turning a resolved repo's git state into a list of changed
// files -- kept separate from src/core/store.ts (which owns the task_scope table) the same way
// core/sections.ts and core/hierarchy.ts are kept separate from store.ts: easy to unit-test without
// spinning up a database.
import { runGitAt } from "./git";

// Minimal glob support: `*` matches any run of characters except `/`, `**` matches any run of
// characters INCLUDING `/` (so `src/**` covers arbitrarily nested paths), and `?` matches exactly
// one non-`/` character. Everything else is treated as a literal (regex-escaped). This intentionally
// does not pull in a glob dependency (none exists in package.json) -- the subset above is exactly
// what the acceptance criteria's examples need (`src/foo/**`) and no more.
function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        // Swallow one following "/" so "a/**" also matches "a" itself (zero nested segments),
        // not just "a/" + something.
        if (glob[i + 1] === "/") i++;
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (/[.+^${}()|[\]\\]/.test(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return new RegExp(`^${out}$`);
}

export function matchesGlob(pattern: string, filePath: string): boolean {
  return globToRegExp(pattern).test(filePath);
}

// A changed file is in-scope if it's named exactly (files) or matched by any declared glob.
export function isFileInScope(filePath: string, files: string[], globs: string[]): boolean {
  if (files.includes(filePath)) return true;
  return globs.some((g) => matchesGlob(g, filePath));
}

// Every path (tracked-changed + untracked-new) that differs between `baselineCommit` and the
// repo's current working tree, deduped and sorted. Two git views are combined because neither alone
// is complete: `git diff --name-only <baseline>` compares the baseline tree against the working
// tree (so it already includes uncommitted edits, not just committed ones) but does NOT list
// untracked files; `git ls-files --others --exclude-standard` fills in exactly those newly-created,
// not-yet-added files. Anything git-ignored is excluded from both, matching how a reviewer would
// read "files touched" (build output, node_modules, etc. were never in scope to begin with).
export function changedFilesSince(repoRoot: string, baselineCommit: string): string[] {
  const tracked = baselineCommit
    ? runGitAt(repoRoot, ["diff", "--name-only", baselineCommit]).split("\n")
    : runGitAt(repoRoot, ["diff", "--name-only", "HEAD"]).split("\n");
  const untracked = runGitAt(repoRoot, ["ls-files", "--others", "--exclude-standard"]).split("\n");
  const all = new Set([...tracked, ...untracked].map((s) => s.trim()).filter((s) => s.length > 0));
  return [...all].sort();
}

export function outOfScopeFiles(changedFiles: string[], files: string[], globs: string[]): string[] {
  return changedFiles.filter((f) => !isFileInScope(f, files, globs));
}
