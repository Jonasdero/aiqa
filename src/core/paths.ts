import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sha256Hex } from "./crypto";

export function workspaceRoot(): string {
  return process.env.AIQA_HOME || path.join(os.homedir(), ".aiqa");
}

// Names the workspace without its path. `aiqa ui` compares it with the id of a running server.
export function workspaceId(): string {
  let root = path.resolve(workspaceRoot());
  try { root = fs.realpathSync(root); } catch { /* not created yet */ }
  return sha256Hex(root).slice(0, 16);
}

export function tasksDir(): string {
  return path.join(workspaceRoot(), "tasks");
}

export function regressionsDir(): string {
  return path.join(workspaceRoot(), "regressions");
}

export function evidenceRootDir(): string {
  return path.join(workspaceRoot(), "evidence");
}

export function evidenceTaskDir(taskId: string): string {
  return path.join(evidenceRootDir(), taskId);
}

export function dbPath(): string {
  return path.join(workspaceRoot(), "aiqa.sqlite");
}

export function configPath(): string {
  return path.join(workspaceRoot(), "config.yml");
}

export function papercutsProjectionPath(): string {
  return path.join(workspaceRoot(), "PAPERCUTS.md");
}

export function eventsJsonlPath(): string {
  return path.join(workspaceRoot(), "events.jsonl");
}

export function gitLockPath(): string {
  return path.join(workspaceRoot(), ".aiqa-git.lock");
}

export function mutationLockPath(): string {
  return path.join(workspaceRoot(), ".aiqa-mutation.lock");
}

export const SYNC_BUSY = "A github sync is running (the github sync lock is busy). Retry when it finishes.";
// Held by `aiqa github sync`, `github unlink` and `project set --github`; always taken before the mutation lock.
export function githubSyncLockPath(): string {
  return path.join(workspaceRoot(), "github-sync.lock");
}
