import { execFileSync } from "node:child_process";
import { createServer } from "../server/server";
import { resolveServerConfig, type ServerMode } from "../server/service-mode";

export function openBrowser(url: string): void {
  try {
    const cmd = process.platform === "darwin" ? "open" : "xdg-open";
    execFileSync(cmd, [url], { stdio: "ignore" });
  } catch {
    // Best-effort only — a headless environment (no `open`/`xdg-open`, no display) must not crash serve.
  }
}

// createServer/openBrowser/resolveServerConfig are injectable so tests can verify runServe's
// wiring (port defaulting, --open behavior, mode plumbing) without binding a real port, launching
// a real browser, or touching real env vars.
export async function runServe(
  opts: { port?: number; open?: boolean; mode?: ServerMode },
  deps: {
    createServer?: typeof createServer;
    openBrowser?: (url: string) => void;
    resolveServerConfig?: typeof resolveServerConfig;
  } = {}
): Promise<void> {
  const create = deps.createServer ?? createServer;
  const open = deps.openBrowser ?? openBrowser;
  const resolveConfig = deps.resolveServerConfig ?? resolveServerConfig;

  const config = resolveConfig({ mode: opts.mode });
  const { url } = create({ port: opts.port ?? 4321, config });
  console.log(`aiqa web UI (${config.mode} mode): ${url}`);
  console.log("Press Ctrl+C to stop.");
  if (opts.open) open(url);
  // Bun.serve keeps the process alive on its own; never return so the CLI process stays up.
  await new Promise<void>(() => {});
}
