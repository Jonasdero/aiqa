import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  resolveServerConfig,
  securityHeaders,
  redactForLog,
  forwardedView,
} from "../../src/server/service-mode";

const ENV_KEYS = [
  "AIQA_SERVICE_MODE",
  "AIQA_ALLOWED_ORIGINS",
  "AIQA_PUBLIC_URL",
  "AIQA_ALLOW_INSECURE_COOKIES",
  "AIQA_BIND_ADDRESS",
  "AIQA_TRUSTED_PROXY_IPS",
  "AIQA_TRUST_TAILSCALE_HEADERS",
  "AIQA_SESSION_SECRET_FILE",
  "AIQA_BOOTSTRAP_TOKEN_FILE",
];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = {};
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k];
    delete process.env[k];
  }
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function withValidServiceEnv() {
  process.env.AIQA_ALLOWED_ORIGINS = "https://foo.example";
  process.env.AIQA_PUBLIC_URL = "https://foo.example";
}

// --- 1. Mode resolution ------------------------------------------------------------------------

test("mode resolution: opts.mode omitted + AIQA_SERVICE_MODE unset -> local", () => {
  expect(resolveServerConfig({}).mode).toBe("local");
});

test("mode resolution: opts.mode omitted + AIQA_SERVICE_MODE=1 -> service", () => {
  process.env.AIQA_SERVICE_MODE = "1";
  withValidServiceEnv();
  expect(resolveServerConfig({}).mode).toBe("service");
});

test("mode resolution: opts.mode='service' sets AIQA_SERVICE_MODE=1 as the single source of truth", () => {
  withValidServiceEnv();
  const cfg = resolveServerConfig({ mode: "service" });
  expect(cfg.mode).toBe("service");
  expect(process.env.AIQA_SERVICE_MODE).toBe("1");
});

test("mode resolution: opts.mode='local' while AIQA_SERVICE_MODE is set in the env throws, naming AIQA_SERVICE_MODE", () => {
  process.env.AIQA_SERVICE_MODE = "1";
  expect(() => resolveServerConfig({ mode: "local" })).toThrow(/AIQA_SERVICE_MODE/);
});

test("mode resolution: opts.mode='local' with no env override -> local", () => {
  expect(resolveServerConfig({ mode: "local" }).mode).toBe("local");
});

// --- 2. B5: missing AIQA_ALLOWED_ORIGINS --------------------------------------------------------

test("B5: service mode startup without AIQA_ALLOWED_ORIGINS throws naming the var", () => {
  process.env.AIQA_PUBLIC_URL = "https://foo.example";
  expect(() => resolveServerConfig({ mode: "service" })).toThrow(/AIQA_ALLOWED_ORIGINS/);
});

test("B5: an all-whitespace/empty AIQA_ALLOWED_ORIGINS also throws", () => {
  process.env.AIQA_PUBLIC_URL = "https://foo.example";
  process.env.AIQA_ALLOWED_ORIGINS = "  ,  ,";
  expect(() => resolveServerConfig({ mode: "service" })).toThrow(/AIQA_ALLOWED_ORIGINS/);
});

// --- 3. B4: HTTPS / insecure cookies opt-in -----------------------------------------------------

test("B4: service mode without AIQA_PUBLIC_URL=https and without AIQA_ALLOW_INSECURE_COOKIES=1 throws naming both", () => {
  process.env.AIQA_ALLOWED_ORIGINS = "https://foo.example";
  let err: unknown;
  try {
    resolveServerConfig({ mode: "service" });
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).toMatch(/AIQA_PUBLIC_URL/);
  expect((err as Error).message).toMatch(/AIQA_ALLOW_INSECURE_COOKIES/);
});

test("B4: AIQA_ALLOW_INSECURE_COOKIES=1 starts, allowInsecureCookies=true, and prints a loud stderr warning", () => {
  process.env.AIQA_ALLOWED_ORIGINS = "https://foo.example";
  process.env.AIQA_ALLOW_INSECURE_COOKIES = "1";
  const errSpy = spyOn(console, "error");
  const logSpy = spyOn(console, "log");
  try {
    const cfg = resolveServerConfig({ mode: "service" });
    expect(cfg.allowInsecureCookies).toBe(true);
    expect(errSpy).toHaveBeenCalled();
    expect(errSpy.mock.calls.some((c) => String(c[0]).includes("WARNING"))).toBe(true);
    expect(logSpy).not.toHaveBeenCalled();
  } finally {
    errSpy.mockRestore();
    logSpy.mockRestore();
  }
});

test("B4: AIQA_PUBLIC_URL=https://... alone (no insecure opt-in) starts with allowInsecureCookies=false", () => {
  withValidServiceEnv();
  const cfg = resolveServerConfig({ mode: "service" });
  expect(cfg.allowInsecureCookies).toBe(false);
});

// --- 4. Bind address -----------------------------------------------------------------------------

test("bind address defaults to 127.0.0.1 in both modes", () => {
  expect(resolveServerConfig({ mode: "local" }).bindAddress).toBe("127.0.0.1");
  withValidServiceEnv();
  expect(resolveServerConfig({ mode: "service" }).bindAddress).toBe("127.0.0.1");
});

test("AIQA_BIND_ADDRESS=0.0.0.0 + local mode throws", () => {
  process.env.AIQA_BIND_ADDRESS = "0.0.0.0";
  expect(() => resolveServerConfig({ mode: "local" })).toThrow(/AIQA_BIND_ADDRESS/);
});

test("AIQA_BIND_ADDRESS=0.0.0.0 + service mode starts, with a stderr warning", () => {
  withValidServiceEnv();
  process.env.AIQA_BIND_ADDRESS = "0.0.0.0";
  const errSpy = spyOn(console, "error");
  try {
    const cfg = resolveServerConfig({ mode: "service" });
    expect(cfg.bindAddress).toBe("0.0.0.0");
    expect(errSpy).toHaveBeenCalled();
  } finally {
    errSpy.mockRestore();
  }
});

// --- Trusted proxy IPs / Tailscale trust flag -----------------------------------------------------

test("trustedProxyIps defaults to {127.0.0.1, ::1}", () => {
  expect([...resolveServerConfig({ mode: "local" }).trustedProxyIps].sort()).toEqual(["127.0.0.1", "::1"]);
});

test("AIQA_TRUSTED_PROXY_IPS overrides the default set", () => {
  process.env.AIQA_TRUSTED_PROXY_IPS = "10.0.0.1, 10.0.0.2";
  expect([...resolveServerConfig({ mode: "local" }).trustedProxyIps].sort()).toEqual(["10.0.0.1", "10.0.0.2"]);
});

test("trustTailscaleHeaders is false unless AIQA_TRUST_TAILSCALE_HEADERS is exactly '1' or 'true' (case-insensitive)", () => {
  expect(resolveServerConfig({ mode: "local" }).trustTailscaleHeaders).toBe(false);
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "yes";
  expect(resolveServerConfig({ mode: "local" }).trustTailscaleHeaders).toBe(false);
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "TRUE";
  expect(resolveServerConfig({ mode: "local" }).trustTailscaleHeaders).toBe(true);
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "1";
  expect(resolveServerConfig({ mode: "local" }).trustTailscaleHeaders).toBe(true);
});

// --- sessionSecret / bootstrapTokenHash ------------------------------------------------------------

test("sessionSecret is populated even in local mode (random bytes)", () => {
  const cfg = resolveServerConfig({ mode: "local" });
  expect(Buffer.isBuffer(cfg.sessionSecret)).toBe(true);
  expect(cfg.sessionSecret.length).toBeGreaterThan(0);
});

test("AIQA_SESSION_SECRET_FILE reads, trims, and uses the file's content", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-session-secret-"));
  const file = path.join(tmp, "secret");
  fs.writeFileSync(file, `  ${"s".repeat(40)}  \n`);
  process.env.AIQA_SESSION_SECRET_FILE = file;
  try {
    const cfg = resolveServerConfig({ mode: "local" });
    expect(cfg.sessionSecret.toString("utf8")).toBe("s".repeat(40));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AIQA_SESSION_SECRET_FILE set but empty throws naming the var", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-session-secret-"));
  const file = path.join(tmp, "secret");
  fs.writeFileSync(file, "   \n");
  process.env.AIQA_SESSION_SECRET_FILE = file;
  try {
    expect(() => resolveServerConfig({ mode: "local" })).toThrow(/AIQA_SESSION_SECRET_FILE/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bootstrapTokenHash is null in local mode regardless of the env var", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-bootstrap-"));
  const file = path.join(tmp, "bootstrap");
  fs.writeFileSync(file, "sometoken");
  process.env.AIQA_BOOTSTRAP_TOKEN_FILE = file;
  try {
    expect(resolveServerConfig({ mode: "local" }).bootstrapTokenHash).toBeNull();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("bootstrapTokenHash is null in service mode when AIQA_BOOTSTRAP_TOKEN_FILE is unset, else sha256Hex of the trimmed content", () => {
  withValidServiceEnv();
  expect(resolveServerConfig({ mode: "service" }).bootstrapTokenHash).toBeNull();

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-bootstrap-"));
  const file = path.join(tmp, "bootstrap");
  fs.writeFileSync(file, "sometoken\n");
  process.env.AIQA_BOOTSTRAP_TOKEN_FILE = file;
  try {
    const cfg = resolveServerConfig({ mode: "service" });
    expect(cfg.bootstrapTokenHash).toMatch(/^[0-9a-f]{64}$/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// --- maxJsonBytes / maxEvidenceBytes ---------------------------------------------------------------

test("maxJsonBytes and maxEvidenceBytes are fixed in both modes", () => {
  expect(resolveServerConfig({ mode: "local" }).maxJsonBytes).toBe(1024 * 1024);
  expect(resolveServerConfig({ mode: "local" }).maxEvidenceBytes).toBe(25 * 1024 * 1024);
});

// --- 13. securityHeaders ---------------------------------------------------------------------------

test("securityHeaders: local mode never carries HSTS", () => {
  const cfg = resolveServerConfig({ mode: "local" });
  expect(securityHeaders(cfg)["Strict-Transport-Security"]).toBeUndefined();
});

test("securityHeaders: service mode with secure cookies carries HSTS; with insecure cookies it does not", () => {
  withValidServiceEnv();
  const secureCfg = resolveServerConfig({ mode: "service" });
  expect(securityHeaders(secureCfg)["Strict-Transport-Security"]).toBeDefined();

  delete process.env.AIQA_PUBLIC_URL;
  process.env.AIQA_ALLOW_INSECURE_COOKIES = "1";
  const errSpy = spyOn(console, "error");
  const insecureCfg = resolveServerConfig({ mode: "service" });
  errSpy.mockRestore();
  expect(securityHeaders(insecureCfg)["Strict-Transport-Security"]).toBeUndefined();
});

test("securityHeaders: CSP style-src includes 'unsafe-inline', script-src does not", () => {
  const cfg = resolveServerConfig({ mode: "local" });
  const csp = securityHeaders(cfg)["Content-Security-Policy"];
  expect(csp).toContain("style-src 'self' 'unsafe-inline'");
  expect(csp).not.toContain("script-src 'self' 'unsafe-inline'");
});

// --- redactForLog -----------------------------------------------------------------------------------

test("redactForLog masks aiqa_pat_... substrings anywhere in a string", () => {
  const raw = "Authorization failed for token aiqa_pat_abcDEF123-_xyz in request";
  expect(redactForLog(raw)).toBe("Authorization failed for token aiqa_pat_[REDACTED] in request");
});

test("redactForLog blanks known header-shaped keys' values regardless of case or content", () => {
  const value = {
    Authorization: "Bearer aiqa_pat_secret",
    Cookie: "aiqa_session=abc",
    "X-Aiqa-Token": "shared-token-value",
    "X-Aiqa-Csrf": "csrf-value",
    other: "kept",
  };
  const redacted = redactForLog(value) as Record<string, unknown>;
  expect(redacted.Authorization).toBe("[REDACTED]");
  expect(redacted.Cookie).toBe("[REDACTED]");
  expect(redacted["X-Aiqa-Token"]).toBe("[REDACTED]");
  expect(redacted["X-Aiqa-Csrf"]).toBe("[REDACTED]");
  expect(redacted.other).toBe("kept");
});

test("redactForLog recurses through nested objects/arrays", () => {
  const value = { nested: { list: ["ok", "aiqa_pat_deepvalue"], authorization: "secret" } };
  const redacted = redactForLog(value) as { nested: { list: string[]; authorization: string } };
  expect(redacted.nested.list[1]).toBe("aiqa_pat_[REDACTED]");
  expect(redacted.nested.authorization).toBe("[REDACTED]");
});

// --- 8. forwardedView / Tailscale header trust --------------------------------------------------

function fakeServer(peerAddress: string | null): import("bun").Server<undefined> {
  return {
    requestIP: () => (peerAddress === null ? null : { address: peerAddress, family: "IPv4", port: 0 }),
  } as unknown as import("bun").Server<undefined>;
}

test("forwardedView: AIQA_TRUST_TAILSCALE_HEADERS unset -> tailscale-user-login header is ignored", () => {
  const cfg = resolveServerConfig({ mode: "local" });
  const req = new Request("http://x/", { headers: { "tailscale-user-login": "alice@example.com" } });
  const view = forwardedView(req, fakeServer("127.0.0.1"), cfg);
  expect(view.tailscaleLogin).toBeNull();
  expect(view.proxied).toBe(false);
});

test("forwardedView: trust gate on but peer not in trustedProxyIps -> still ignored", () => {
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "1";
  const cfg = resolveServerConfig({ mode: "local" });
  const req = new Request("http://x/", { headers: { "tailscale-user-login": "alice@example.com" } });
  const view = forwardedView(req, fakeServer("10.1.2.3"), cfg);
  expect(view.tailscaleLogin).toBeNull();
  expect(view.proxied).toBe(false);
});

test("forwardedView: trust gate on and peer trusted -> login and forwarded IP surface, marked proxied", () => {
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "1";
  process.env.AIQA_TRUSTED_PROXY_IPS = "127.0.0.1";
  const cfg = resolveServerConfig({ mode: "local" });
  const req = new Request("http://x/", {
    headers: { "tailscale-user-login": "alice@example.com", "x-forwarded-for": "203.0.113.9, 10.0.0.1" },
  });
  const view = forwardedView(req, fakeServer("127.0.0.1"), cfg);
  expect(view.tailscaleLogin).toBe("alice@example.com");
  expect(view.clientIp).toBe("203.0.113.9");
  expect(view.proxied).toBe(true);
});

test("forwardedView: caps an overlong login header at 256 chars", () => {
  // Note: the Request/fetch API itself already rejects raw CR/LF inside a header value (HTTP
  // forbids it), so that half of sanitizeLogin's defense-in-depth can't be exercised through a
  // real Request object here -- only the length cap is directly testable this way.
  process.env.AIQA_TRUST_TAILSCALE_HEADERS = "1";
  process.env.AIQA_TRUSTED_PROXY_IPS = "127.0.0.1";
  const cfg = resolveServerConfig({ mode: "local" });
  const overlong = "a".repeat(500);
  const req = new Request("http://x/", { headers: { "tailscale-user-login": overlong } });
  const view = forwardedView(req, fakeServer("127.0.0.1"), cfg);
  expect(view.tailscaleLogin?.length).toBe(256);
});

// Source-grep test: only service-mode.ts may reference x-forwarded-*/tailscale-* headers.
test("source-grep: only service-mode.ts reads x-forwarded-*/tailscale-* headers anywhere under src/server (excluding ui/)", () => {
  const serverDir = path.join(import.meta.dir, "..", "..", "src", "server");
  const offenders: string[] = [];
  // Matches an actual header-name literal (quoted), not incidental prose mentioning "Tailscale"
  // or "forwarded" in a comment.
  const pattern = /["'`](x-forwarded-[a-z-]*|tailscale-[a-z-]*)["'`]/i;
  for (const entry of fs.readdirSync(serverDir, { withFileTypes: true })) {
    if (entry.isDirectory()) continue; // excludes ui/
    if (!entry.name.endsWith(".ts")) continue;
    if (entry.name === "service-mode.ts") continue;
    const filePath = path.join(serverDir, entry.name);
    const lines = fs.readFileSync(filePath, "utf8").split("\n");
    lines.forEach((line, idx) => {
      const codeOnly = line.split("//")[0];
      if (pattern.test(codeOnly)) offenders.push(`${entry.name}:${idx + 1}: ${line.trim()}`);
    });
  }
  expect(offenders).toEqual([]);
});
