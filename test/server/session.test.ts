import { test, expect } from "bun:test";
import crypto from "node:crypto";
import { issueSession, verifySession, verifyCsrf, clearSessionCookies, revokeSession } from "../../src/server/session";
import type { ServerConfig } from "../../src/server/service-mode";

function makeCfg(overrides?: Partial<ServerConfig>): ServerConfig {
  return {
    mode: "service",
    bindAddress: "127.0.0.1",
    allowedOrigins: ["https://foo.example"],
    trustedProxyIps: new Set(["127.0.0.1"]),
    trustTailscaleHeaders: false,
    maxJsonBytes: 1024 * 1024,
    maxEvidenceBytes: 25 * 1024 * 1024,
    sessionSecret: Buffer.from("test-secret-key-material"),
    bootstrapTokenHash: null,
    allowInsecureCookies: false,
    ...overrides,
  };
}

function cookieValueOf(setCookie: string, name: string): string {
  const match = setCookie.match(new RegExp(`^${name}=([^;]*)`));
  if (!match) throw new Error(`cookie ${name} not found in ${setCookie}`);
  return match[1];
}

test("issueSession sets __Host- prefixed, Secure, HttpOnly session cookie and a non-HttpOnly CSRF cookie by default", () => {
  const cfg = makeCfg();
  const { setCookies, csrfToken } = issueSession(cfg, { principalId: "PRIN-0001", actor: "steve" });
  const sessionCookie = setCookies.find((c) => c.startsWith("__Host-aiqa_session="));
  const csrfCookie = setCookies.find((c) => c.startsWith("__Host-aiqa_csrf="));
  expect(sessionCookie).toBeDefined();
  expect(csrfCookie).toBeDefined();
  expect(sessionCookie).toContain("HttpOnly");
  expect(sessionCookie).toContain("Secure");
  expect(sessionCookie).toContain("SameSite=Lax");
  expect(csrfCookie).not.toContain("HttpOnly");
  expect(csrfCookie).toContain("Secure");
  expect(cookieValueOf(csrfCookie as string, "__Host-aiqa_csrf")).toBe(csrfToken);
});

test("issueSession with allowInsecureCookies=true uses plain (non __Host-) names and omits Secure", () => {
  const cfg = makeCfg({ allowInsecureCookies: true });
  const { setCookies } = issueSession(cfg, { principalId: null, actor: "bootstrap" });
  const sessionCookie = setCookies.find((c) => c.startsWith("aiqa_session="));
  expect(sessionCookie).toBeDefined();
  expect(sessionCookie).not.toContain("__Host-");
  expect(sessionCookie?.toLowerCase()).not.toContain("secure");
});

test("verifySession accepts a just-issued session and returns its payload", () => {
  const cfg = makeCfg();
  const { setCookies } = issueSession(cfg, { principalId: "PRIN-0001", actor: "steve", tokenId: "PTOK-0001" });
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
  const payload = verifySession(cookieHeader, cfg);
  expect(payload).not.toBeNull();
  expect(payload?.principalId).toBe("PRIN-0001");
  expect(payload?.actor).toBe("steve");
  expect(payload?.tokenId).toBe("PTOK-0001");
});

test("verifySession rejects a missing cookie", () => {
  const cfg = makeCfg();
  expect(verifySession(null, cfg)).toBeNull();
  expect(verifySession("", cfg)).toBeNull();
});

test("verifySession rejects a tampered payload (signature no longer matches)", () => {
  const cfg = makeCfg();
  const { setCookies } = issueSession(cfg, { principalId: "PRIN-0001", actor: "steve" });
  const sessionCookie = setCookies.find((c) => c.startsWith("__Host-aiqa_session=")) as string;
  const value = cookieValueOf(sessionCookie, "__Host-aiqa_session");
  const [payloadB64] = value.split(".");
  const tampered = `${payloadB64}.deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdead`;
  expect(verifySession(`__Host-aiqa_session=${tampered}`, cfg)).toBeNull();
});

test("verifySession rejects a signature signed with a different secret", () => {
  const cfg1 = makeCfg({ sessionSecret: Buffer.from("secret-one") });
  const cfg2 = makeCfg({ sessionSecret: Buffer.from("secret-two") });
  const { setCookies } = issueSession(cfg1, { principalId: "PRIN-0001", actor: "steve" });
  const cookieHeader = setCookies.map((c) => c.split(";")[0]).join("; ");
  expect(verifySession(cookieHeader, cfg2)).toBeNull();
});

test("verifySession rejects an expired session", () => {
  const cfg = makeCfg();
  const { setCookies } = issueSession(cfg, { principalId: null, actor: "bootstrap" });
  const sessionCookie = setCookies.find((c) => c.startsWith("__Host-aiqa_session=")) as string;
  const value = cookieValueOf(sessionCookie, "__Host-aiqa_session");
  const [payloadB64, sig] = value.split(".");
  const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  payload.exp = Date.now() - 1000;
  // Re-sign with the tampered (expired) payload using the same secret to isolate the expiry check
  // from the signature check.
  const newPayloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const newSig = crypto.createHmac("sha256", cfg.sessionSecret).update(newPayloadB64).digest("base64url");
  void sig;
  const cookieHeader = `__Host-aiqa_session=${newPayloadB64}.${newSig}`;
  expect(verifySession(cookieHeader, cfg)).toBeNull();
});

test("verifySession never throws on garbage cookie input", () => {
  const cfg = makeCfg();
  expect(() => verifySession("__Host-aiqa_session=not-even-base64.garbage", cfg)).not.toThrow();
  expect(verifySession("__Host-aiqa_session=not-even-base64.garbage", cfg)).toBeNull();
  expect(() => verifySession("__Host-aiqa_session=nodothere", cfg)).not.toThrow();
});

// --- CSRF matrix (item 10) -----------------------------------------------------------------------

function issueAndBuildRequest(cfg: ServerConfig) {
  const { setCookies, csrfToken } = issueSession(cfg, { principalId: "PRIN-0001", actor: "steve" });
  const sessionCookiePair = (setCookies.find((c) => c.startsWith("__Host-aiqa_session=")) as string).split(";")[0];
  const csrfCookiePair = (setCookies.find((c) => c.startsWith("__Host-aiqa_csrf=")) as string).split(";")[0];
  const session = verifySession(sessionCookiePair, cfg);
  if (!session) throw new Error("expected a valid session");
  return { session, sessionCookiePair, csrfCookiePair, csrfToken };
}

test("verifyCsrf rejects when the X-Aiqa-Csrf header is missing", () => {
  const cfg = makeCfg();
  const { session, sessionCookiePair, csrfCookiePair } = issueAndBuildRequest(cfg);
  const req = new Request("http://x/api/tasks", {
    method: "POST",
    headers: { cookie: `${sessionCookiePair}; ${csrfCookiePair}` },
  });
  expect(verifyCsrf(req, session, cfg)).toBe(false);
});

test("verifyCsrf rejects when the header doesn't match the cookie", () => {
  const cfg = makeCfg();
  const { session, sessionCookiePair, csrfCookiePair } = issueAndBuildRequest(cfg);
  const req = new Request("http://x/api/tasks", {
    method: "POST",
    headers: { cookie: `${sessionCookiePair}; ${csrfCookiePair}`, "X-Aiqa-Csrf": "totally-wrong-value" },
  });
  expect(verifyCsrf(req, session, cfg)).toBe(false);
});

test("verifyCsrf rejects a header/cookie pair planted directly (not issued by issueSession), proving session-binding not just double-submit", () => {
  const cfg = makeCfg();
  const { session, sessionCookiePair } = issueAndBuildRequest(cfg);
  const plantedCsrf = "attacker-planted-csrf-value";
  const req = new Request("http://x/api/tasks", {
    method: "POST",
    headers: {
      cookie: `${sessionCookiePair}; __Host-aiqa_csrf=${plantedCsrf}`,
      "X-Aiqa-Csrf": plantedCsrf,
    },
  });
  // Header matches the (attacker-planted) cookie, but sha256Hex(header) !== session.csrfHash.
  expect(verifyCsrf(req, session, cfg)).toBe(false);
});

test("verifyCsrf accepts the correct triple: session + matching CSRF cookie + matching header", () => {
  const cfg = makeCfg();
  const { session, sessionCookiePair, csrfCookiePair, csrfToken } = issueAndBuildRequest(cfg);
  const req = new Request("http://x/api/tasks", {
    method: "POST",
    headers: { cookie: `${sessionCookiePair}; ${csrfCookiePair}`, "X-Aiqa-Csrf": csrfToken },
  });
  expect(verifyCsrf(req, session, cfg)).toBe(true);
});

// --- clearSessionCookies --------------------------------------------------------------------------

test("clearSessionCookies mirrors the issuing cookies' name/attributes with Max-Age=0", () => {
  const cfg = makeCfg();
  const [sessionClear, csrfClear] = clearSessionCookies(cfg);
  expect(sessionClear).toContain("__Host-aiqa_session=;");
  expect(sessionClear).toContain("Max-Age=0");
  expect(sessionClear).toContain("HttpOnly");
  expect(sessionClear).toContain("Secure");
  expect(csrfClear).toContain("__Host-aiqa_csrf=;");
  expect(csrfClear).toContain("Max-Age=0");
  expect(csrfClear).not.toContain("HttpOnly");
});

test("revokeSession invalidates only that session's cookie, not other sessions", () => {
  const cfg = makeCfg({ allowInsecureCookies: true });
  const a = issueSession(cfg, { principalId: null, actor: "a" });
  const b = issueSession(cfg, { principalId: null, actor: "b" });
  const headerOf = (c: { setCookies: string[] }) => c.setCookies[0].split(";")[0];
  const sessionA = verifySession(headerOf(a), cfg);
  expect(sessionA).not.toBeNull();
  revokeSession(sessionA!);
  expect(verifySession(headerOf(a), cfg)).toBeNull();
  expect(verifySession(headerOf(b), cfg)).not.toBeNull();
});
