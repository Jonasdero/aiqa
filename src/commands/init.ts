import fs from "node:fs";
import { tasksDir, regressionsDir, workspaceRoot } from "../core/paths";
import { getDb } from "../core/db";

export function runInit(): void {
  fs.mkdirSync(tasksDir(), { recursive: true });
  fs.mkdirSync(regressionsDir(), { recursive: true });
  getDb().close();
  console.log(`Initialized aiqa workspace at ${workspaceRoot()}`);
}
