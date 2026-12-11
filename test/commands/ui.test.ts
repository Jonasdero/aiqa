import { test, expect, afterEach } from "bun:test";
import fs from "node:fs"; import path from "node:path"; import os from "node:os"; import net from "node:net";
import { runUi, probeServer } from "../../src/commands/ui";
import { workspaceId } from "../../src/core/paths";

const quiet = { log: () => {} };

const mine = () => workspaceId();
const noChild = () => ({ pid: 1, kill: () => {} });

test("runUi reuses a running server: no spawn, opens the URL", async () => {
  const spawned: number[] = []; const opened: string[] = [];
  const result = await runUi({ port: 4777, open: true }, {
    ...quiet, probe: async () => ({ workspace: mine(), pid: 7 }),
    spawnServer: (port) => { spawned.push(port); return noChild(); }, openBrowser: (u) => opened.push(u),
  });
  expect(result).toEqual({ url: "http://127.0.0.1:4777", started: false, pid: 7 });
  expect(spawned).toEqual([]);
  expect(opened).toEqual(["http://127.0.0.1:4777"]);
});

test("runUi starts the server once when none answers, waits until it does, then opens", async () => {
  const spawned: number[] = []; const opened: string[] = [];
  let probes = 0;
  const result = await runUi({ open: true, pollMs: 1 }, {
    ...quiet, probe: async () => (++probes > 3 ? { workspace: mine(), pid: 42 } : null),
    spawnServer: (port) => { spawned.push(port); return { pid: 42, kill: () => {} }; }, openBrowser: (u) => opened.push(u),
  });
  expect(result).toEqual({ url: "http://127.0.0.1:4321", started: true, pid: 42 });
  expect(spawned).toEqual([4321]);
  expect(opened).toEqual(["http://127.0.0.1:4321"]);
});

test("runUi reports the answering server and stops its own when another start won the port", async () => {
  let probes = 0; let kills = 0;
  const result = await runUi({ pollMs: 1 }, {
    ...quiet, probe: async () => (++probes > 1 ? { workspace: mine(), pid: 99 } : null), spawnServer: () => ({ pid: 42, kill: () => { kills++; } }),
  });
  expect(result).toEqual({ url: "http://127.0.0.1:4321", started: false, pid: 99 });
  expect(kills).toBe(1);
});

test("runUi refuses a server of another workspace: no spawn, no browser", async () => {
  const spawned: number[] = []; const opened: string[] = [];
  const run = runUi({ port: 4777, open: true }, {
    ...quiet, probe: async () => ({ workspace: "another", pid: 7 }),
    spawnServer: (port) => { spawned.push(port); return noChild(); }, openBrowser: (u) => opened.push(u),
  });
  await expect(run).rejects.toThrow("Another server runs at http://127.0.0.1:4777");
  expect(spawned).toEqual([]);
  expect(opened).toEqual([]);
});

test("runUi does not open a browser without open", async () => {
  const opened: string[] = [];
  await runUi({}, { ...quiet, probe: async () => ({ workspace: mine(), pid: 7 }), spawnServer: noChild, openBrowser: (u) => opened.push(u) });
  expect(opened).toEqual([]);
});

test("runUi stops its server and names the manual command when the server never answers", async () => {
  const opened: string[] = []; let kills = 0;
  const run = runUi({ port: 4777, open: true, pollMs: 1, timeoutMs: 20 }, {
    ...quiet, probe: async () => null, spawnServer: () => ({ pid: 1, kill: () => { kills++; } }), openBrowser: (u) => opened.push(u),
  });
  await expect(run).rejects.toThrow("aiqa serve --port 4777");
  expect(kills).toBe(1);
  expect(opened).toEqual([]);
});

// Real processes: the first call starts a detached `aiqa serve`, the second call finds it.
const tmpHomes: string[] = []; let pid: number | undefined;
const homeBefore = process.env.AIQA_HOME;
function tmpHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-ui-")); tmpHomes.push(dir); process.env.AIQA_HOME = dir;
  return dir;
}
afterEach(() => {
  if (pid) { try { process.kill(pid); } catch { /* already gone */ } pid = undefined; }
  if (tmpHomes.length && homeBefore === undefined) delete process.env.AIQA_HOME;
  else if (tmpHomes.length) process.env.AIQA_HOME = homeBefore;
  for (const dir of tmpHomes.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const { port } = srv.address() as net.AddressInfo; srv.close(() => resolve(port)); });
  });
}

test("end to end: aiqa ui starts the server on demand, reuses it, and refuses another workspace", async () => {
  tmpHome();
  const port = await freePort();
  expect(await probeServer(`http://127.0.0.1:${port}`)).toBeNull();

  // The pid comes from the answering server, so a failed assertion below still gets it stopped.
  const first = await runUi({ port }, { ...quiet, log: (line) => { pid = Number(/pid (\d+)/.exec(line)?.[1]); } });
  expect(first).toEqual({ url: `http://127.0.0.1:${port}`, started: true, pid });
  expect(await fetch(first.url).then((r) => r.text())).toContain("<title>aiqa</title>");

  expect(await runUi({ port }, quiet)).toEqual({ url: first.url, started: false, pid });

  tmpHome();
  await expect(runUi({ port }, quiet)).rejects.toThrow("Another server runs at");
}, 20_000);

test("runUi refuses a port that another program serves: no spawn", async () => {
  const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("<title>something else</title>") });
  const spawned: number[] = [];
  try {
    const run = runUi({ port: other.port }, { ...quiet, spawnServer: (port) => { spawned.push(port); return noChild(); } });
    await expect(run).rejects.toThrow("Another server runs at");
    expect(spawned).toEqual([]);
  } finally { other.stop(true); }
});
