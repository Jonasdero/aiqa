import { test, expect } from "bun:test";
import { runServe } from "../../src/commands/serve";
import type { createServer as createServerType } from "../../src/server/server";
import type { resolveServerConfig as resolveServerConfigType } from "../../src/server/service-mode";

// runServe never resolves (Bun.serve keeps the process alive on purpose), so we never await it
// directly. Everything runServe does before that final hung promise — including the createServer
// and openBrowser calls — runs synchronously during the call, since there's no `await` before it.
// So by the time the call to runServe(...) returns (a still-pending promise), its side effects have
// already happened and can be asserted immediately without needing to flush microtasks.

function fakeResolveServerConfig(): typeof resolveServerConfigType {
  return ((opts: { mode?: "local" | "service" }) =>
    ({
      mode: opts.mode ?? "local",
      bindAddress: "127.0.0.1",
      allowedOrigins: [],
      trustedProxyIps: new Set(),
      trustTailscaleHeaders: false,
      maxJsonBytes: 1,
      maxEvidenceBytes: 1,
      sessionSecret: Buffer.from("x"),
      bootstrapTokenHash: null,
      allowInsecureCookies: false,
    })) as unknown as typeof resolveServerConfigType;
}

function fakeCreateServer(calls: { port: number }[]) {
  return ((opts: { port: number }) => {
    calls.push({ port: opts.port });
    return { server: {} as unknown, url: `http://127.0.0.1:${opts.port || 9999}`, token: "t" };
  }) as unknown as typeof createServerType;
}

test("runServe uses the default port 4321 when opts.port is omitted", () => {
  const calls: { port: number }[] = [];
  void runServe({}, { createServer: fakeCreateServer(calls), resolveServerConfig: fakeResolveServerConfig() });
  expect(calls).toEqual([{ port: 4321 }]);
});

test("runServe respects a custom port option", () => {
  const calls: { port: number }[] = [];
  void runServe(
    { port: 5555 },
    { createServer: fakeCreateServer(calls), resolveServerConfig: fakeResolveServerConfig() }
  );
  expect(calls).toEqual([{ port: 5555 }]);
});

test("runServe attempts to open the browser when --open is passed", () => {
  const opened: string[] = [];
  void runServe(
    { port: 6000, open: true },
    {
      createServer: fakeCreateServer([]),
      openBrowser: (url) => opened.push(url),
      resolveServerConfig: fakeResolveServerConfig(),
    }
  );
  expect(opened).toEqual(["http://127.0.0.1:6000"]);
});

test("runServe does NOT attempt to open the browser when --open is omitted", () => {
  const opened: string[] = [];
  void runServe(
    { port: 6001 },
    {
      createServer: fakeCreateServer([]),
      openBrowser: (url) => opened.push(url),
      resolveServerConfig: fakeResolveServerConfig(),
    }
  );
  expect(opened).toEqual([]);
});

test("runServe passes the resolved mode through to its startup banner (mode plumbing wiring)", () => {
  const seenModes: string[] = [];
  void runServe(
    { port: 6002, mode: "service" },
    {
      createServer: fakeCreateServer([]),
      resolveServerConfig: ((opts: { mode?: "local" | "service" }) => {
        seenModes.push(opts.mode ?? "undefined");
        return fakeResolveServerConfig()(opts);
      }) as unknown as typeof resolveServerConfigType,
    }
  );
  expect(seenModes).toEqual(["service"]);
});
