import fs from "node:fs";
import path from "node:path";
import { workspaceRoot } from "../core/paths";
import { runGit, writeEventsJsonl, withGitLock, gitLogForTask, gitDiffForTask, assertValidTaskId, assertValidCommit } from "../core/git";
import { writeConfig } from "../core/config";
import { withMutationLock } from "../core/lock";
import { exportAllProjections, importFromMarkdown, loadTask } from "../core/store";
import { taskFilePath } from "../core/task";

export function runGitInit(): void {
  const root = workspaceRoot();
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(path.join(root, ".git"))) runGit(["init"]);
  runGit(["config", "user.email", "aiqa@local"]);
  runGit(["config", "user.name", "aiqa"]);
  fs.writeFileSync(path.join(root, ".gitignore"), "aiqa.sqlite\naiqa.sqlite-journal\naiqa.sqlite-wal\naiqa.sqlite-shm\n.aiqa-git.lock*\n.aiqa-mutation.lock*\n");
  writeConfig({ git: { enabled: true, auto_commit: true } });
  // Same locked critical section as autoCommit (finding P1) so an init and a concurrent autoCommit
  // (or a second init) cannot interleave their export->events->add->commit sequences.
  withGitLock(() => {
    exportAllProjections();
    writeEventsJsonl();
    runGit(["add", "-A"]);
    if (runGit(["status", "--porcelain"]).trim()) runGit(["commit", "-m", "aiqa: init audit log"]);
  });
  console.log(`Initialized git audit log at ${root}`);
}

export function runGitSnapshot(): void {
  // Same locked critical section as autoCommit/runGitInit (finding P1) so a manual snapshot cannot
  // interleave with a concurrent auto-commit and stage a mixed projection/events state.
  withGitLock(() => {
    exportAllProjections();
    writeEventsJsonl();
    runGit(["add", "-A"]);
    if (!runGit(["status", "--porcelain"]).trim()) { console.log("Nothing to snapshot."); return; }
    runGit(["commit", "-m", "aiqa: snapshot"]);
    console.log("Snapshot committed.");
  });
}

export function runGitLog(id?: string): void {
  console.log(gitLogForTask(id).map((e) => `${e.hash} ${e.subject}`).join("\n"));
}
export function runGitDiff(id?: string): void {
  console.log(gitDiffForTask(id).trimEnd());
}

export function runGitRestore(id: string, commit: string): void {
  assertValidTaskId(id);
  assertValidCommit(commit);
  withMutationLock(() => {
    // Confirm the task exists in the DB BEFORE writing anything to disk — loadTask throws
    // `Task not found: ${id}` for an unknown id, so a bad id can never leave a stray
    // tasks/<id>.md file behind (it used to write first and only discover the mismatch after).
    loadTask(id);
    const content = runGit(["show", `${commit}:tasks/${id}.md`]);
    fs.writeFileSync(taskFilePath(id), content);
    // Finding 7: scope the re-import to THIS task's file only, so a concurrent uncommitted edit to
    // another task's projection can never be swept into the DB as a side effect of a restore.
    const res = importFromMarkdown(id);
    if (res.updated === 0) throw new Error(`Restore did not match a task in the database: ${id}`);
  });
  console.log(`Restored ${id} projection from ${commit} and re-imported its editable fields into SQLite.`);
  console.log("Note: append-only history (test runs, comments, events) added after that commit is NOT rewound.");
}
