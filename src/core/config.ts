import fs from "node:fs";
import { configPath, workspaceRoot } from "./paths";

export type Config = { git: { enabled: boolean; auto_commit: boolean } };

export function readConfig(): Config {
  if (!fs.existsSync(configPath())) return { git: { enabled: false, auto_commit: false } };
  const parsed = Bun.YAML.parse(fs.readFileSync(configPath(), "utf-8")) as { git?: { enabled?: unknown; auto_commit?: unknown } } | null;
  const git = parsed?.git ?? {};
  return { git: { enabled: git.enabled === true, auto_commit: git.auto_commit === true } };
}

export function writeConfig(config: Config): void {
  fs.mkdirSync(workspaceRoot(), { recursive: true });
  fs.writeFileSync(configPath(), Bun.YAML.stringify(config));
}
