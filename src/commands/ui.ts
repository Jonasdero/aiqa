import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { workspaceId } from "../core/paths";
import { openBrowser } from "./serve";

type Found = { workspace?: string; pid?: number };
type Child = { pid?: number; kill: () => unknown };

// What answers HTTP at `url`, or null when nothing does. Only a local-mode aiqa server names its
// workspace and its process id.
export async function probeServer(url: string): Promise<Found | null> {
  try {
    const res = await fetch(`${url}/`, { signal: AbortSignal.timeout(1000), redirect: "manual" });
    return { workspace: res.headers.get("x-aiqa-workspace") ?? undefined, pid: Number(res.headers.get("x-aiqa-pid")) || undefined };
  } catch {
    return null;
  }
}

// Starts `aiqa serve` as a detached process that outlives this command.
function spawnServer(port: number): Child {
  const cli = fileURLToPath(new URL("../cli.ts", import.meta.url));
  const child = spawn(process.execPath, [cli, "serve", "--port", String(port)], { detached: true, stdio: "ignore" });
  child.on("error", () => {}); // a failed spawn shows as the start timeout below
  child.unref();
  return child;
}

// `aiqa ui`: reuse the server on the port when one runs, else start it and wait until it answers.
export async function runUi(
  opts: { port?: number; open?: boolean; pollMs?: number; timeoutMs?: number },
  deps: {
    probe?: (url: string) => Promise<Found | null>;
    spawnServer?: (port: number) => Child;
    openBrowser?: (url: string) => void;
    log?: (line: string) => void;
  } = {}
): Promise<{ url: string; started: boolean; pid?: number }> {
  const probe = deps.probe ?? probeServer;
  const log = deps.log ?? console.log;
  const port = opts.port ?? 4321;
  const url = `http://127.0.0.1:${port}`;

  // A server of another workspace would show, and change, the wrong tasks.
  const find = async (): Promise<Found | null> => {
    const found = await probe(url);
    if (found && found.workspace !== workspaceId()) {
      throw new Error(`Another server runs at ${url}: another program, or an aiqa server of a different workspace, in service mode, or of an older version. Stop it, or use --port <n>.`);
    }
    return found;
  };

  let server = await find();
  let started = false;
  if (!server) {
    const child = (deps.spawnServer ?? spawnServer)(port);
    const deadline = Date.now() + (opts.timeoutMs ?? 10_000);
    try {
      while (!(server = await find())) {
        if (Date.now() > deadline) {
          throw new Error(`The aiqa server did not start at ${url}. Run "aiqa serve --port ${port}" to see the error.`);
        }
        await new Promise((resolve) => setTimeout(resolve, opts.pollMs ?? 100));
      }
    } catch (err) {
      child.kill();
      throw err;
    }
    // When two calls start at the same time, one server gets the port. Report that one, and stop
    // the other, so that it cannot take the port later.
    started = server.pid === child.pid;
    if (!started) child.kill();
  }
  log(`aiqa web UI: ${url} (${started ? "started in the background" : "already running"}, pid ${server.pid})`);
  if (opts.open) (deps.openBrowser ?? openBrowser)(url);
  return { url, started, pid: server.pid };
}
