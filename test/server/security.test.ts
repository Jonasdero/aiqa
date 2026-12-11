import { test, expect, spyOn } from "bun:test";
import crypto from "node:crypto";
import { isAuthorizedRequest, isTrustedLocalRequest } from "../../src/server/security";

function req(headers: Record<string, string>): Request {
  return new Request("http://127.0.0.1:4321/api/tasks/QA-0001/move", { method: "POST", headers });
}

function authReq(headers: Record<string, string>, query = ""): { req: Request; url: URL } {
  const url = new URL(`http://127.0.0.1:4321/api/tasks${query}`);
  return { req: new Request(url, { headers }), url };
}
test("accepts a same-origin localhost request", () => {
  expect(isTrustedLocalRequest(req({ host: "127.0.0.1:4321", origin: "http://127.0.0.1:4321" }), 4321)).toBe(true);
});
test("accepts when Origin is absent (non-browser client / same-origin fetch)", () => {
  expect(isTrustedLocalRequest(req({ host: "localhost:4321" }), 4321)).toBe(true);
});
test("rejects a cross-origin Origin", () => {
  expect(isTrustedLocalRequest(req({ host: "127.0.0.1:4321", origin: "http://evil.example" }), 4321)).toBe(false);
});
test("rejects a rebound external Host", () => {
  expect(isTrustedLocalRequest(req({ host: "attacker.example:4321" }), 4321)).toBe(false);
});
test("rejects a same-hostname Origin on the wrong port (still cross-origin per browser rules)", () => {
  expect(isTrustedLocalRequest(req({ host: "127.0.0.1:4321", origin: "http://127.0.0.1:9999" }), 4321)).toBe(false);
});
test("rejects an Origin with no explicit port (implied :80) against a non-80 server port", () => {
  expect(isTrustedLocalRequest(req({ host: "127.0.0.1:4321", origin: "http://127.0.0.1" }), 4321)).toBe(false);
});
test("accepts a bracketed IPv6 loopback Host matching the server port (previously wrongly rejected because splitHostPort didn't strip brackets, so the hostname never matched LOCAL_HOSTNAMES)", () => {
  expect(isTrustedLocalRequest(req({ host: "[::1]:4321" }), 4321)).toBe(true);
});
test("rejects a bracketed IPv6 loopback Host on a mismatched port (port check still applies after bracket stripping)", () => {
  expect(isTrustedLocalRequest(req({ host: "[::1]:9999" }), 4321)).toBe(false);
});
test("accepts a Host header with no port at all (documents existing behavior: port check is skipped when hostPort is undefined, not a new guarantee)", () => {
  expect(isTrustedLocalRequest(req({ host: "127.0.0.1" }), 4321)).toBe(true);
});

test("isAuthorizedRequest accepts the correct token via header and cookie", () => {
  const token = "s3cr3t-token";
  const { req: headerReq, url: headerUrl } = authReq({ "X-Aiqa-Token": token });
  expect(isAuthorizedRequest(headerReq, headerUrl, token)).toBe(true);

  const { req: cookieReq, url: cookieUrl } = authReq({ cookie: `aiqa_token=${token}` });
  expect(isAuthorizedRequest(cookieReq, cookieUrl, token)).toBe(true);
});

test("isAuthorizedRequest rejects an incorrect token via header and cookie", () => {
  const token = "s3cr3t-token";
  const { req: headerReq, url: headerUrl } = authReq({ "X-Aiqa-Token": "wrong" });
  expect(isAuthorizedRequest(headerReq, headerUrl, token)).toBe(false);

  const { req: cookieReq, url: cookieUrl } = authReq({ cookie: "aiqa_token=wrong" });
  expect(isAuthorizedRequest(cookieReq, cookieUrl, token)).toBe(false);
});

test("isAuthorizedRequest rejects a request presenting the token ONLY via the ?token= query param (query-param auth was removed)", () => {
  const token = "s3cr3t-token";
  const { req, url } = authReq({}, `?token=${token}`);
  expect(isAuthorizedRequest(req, url, token)).toBe(false);
});

test("isAuthorizedRequest rejects a token of a different length than the real token (no throw on length mismatch)", () => {
  const token = "s3cr3t-token";
  const { req: headerReq, url: headerUrl } = authReq({ "X-Aiqa-Token": "short" });
  expect(isAuthorizedRequest(headerReq, headerUrl, token)).toBe(false);

  const { req: longReq, url: longUrl } = authReq({ "X-Aiqa-Token": token + "-extra-long-suffix" });
  expect(isAuthorizedRequest(longReq, longUrl, token)).toBe(false);
});

test("isAuthorizedRequest rejects when no credential is present", () => {
  const { req: noneReq, url: noneUrl } = authReq({});
  expect(isAuthorizedRequest(noneReq, noneUrl, "s3cr3t-token")).toBe(false);
});

test("isAuthorizedRequest uses crypto.timingSafeEqual for the comparison, not a plain === check", () => {
  const spy = spyOn(crypto, "timingSafeEqual");
  try {
    const token = "s3cr3t-token";
    const { req: headerReq, url: headerUrl } = authReq({ "X-Aiqa-Token": token });
    expect(isAuthorizedRequest(headerReq, headerUrl, token)).toBe(true);
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

test("isAuthorizedRequest falls through an empty header token to the cookie", () => {
  const token = "s3cr3t-token";
  const { req, url } = authReq({ "X-Aiqa-Token": "", cookie: `aiqa_token=${token}` });
  expect(isAuthorizedRequest(req, url, token)).toBe(true);
});

test("isAuthorizedRequest finds aiqa_token among multiple cookies regardless of position", () => {
  const token = "s3cr3t-token";
  const { req: firstReq, url: firstUrl } = authReq({ cookie: `aiqa_token=${token}; other=1; another=2` });
  expect(isAuthorizedRequest(firstReq, firstUrl, token)).toBe(true);

  const { req: lastReq, url: lastUrl } = authReq({ cookie: `other=1; another=2; aiqa_token=${token}` });
  expect(isAuthorizedRequest(lastReq, lastUrl, token)).toBe(true);

  const { req: middleReq, url: middleUrl } = authReq({ cookie: `other=1; aiqa_token=${token}; another=2` });
  expect(isAuthorizedRequest(middleReq, middleUrl, token)).toBe(true);
});

test("isAuthorizedRequest rejects when the correct token is present only under the wrong cookie name", () => {
  const token = "s3cr3t-token";
  const { req, url } = authReq({ cookie: `not_aiqa_token=${token}; session=abc` });
  expect(isAuthorizedRequest(req, url, token)).toBe(false);
});

test("isAuthorizedRequest handles malformed cookie strings without throwing", () => {
  const token = "s3cr3t-token";

  const { req: noEqualsReq, url: noEqualsUrl } = authReq({ cookie: "justsomejunk;;;" });
  expect(isAuthorizedRequest(noEqualsReq, noEqualsUrl, token)).toBe(false);

  const { req: emptyReq, url: emptyUrl } = authReq({ cookie: "" });
  expect(isAuthorizedRequest(emptyReq, emptyUrl, token)).toBe(false);

  const { req: onlySemicolonsReq, url: onlySemicolonsUrl } = authReq({ cookie: ";;;" });
  expect(isAuthorizedRequest(onlySemicolonsReq, onlySemicolonsUrl, token)).toBe(false);

  const { req: trailingSemicolonReq, url: trailingSemicolonUrl } = authReq({ cookie: `aiqa_token=${token};` });
  expect(isAuthorizedRequest(trailingSemicolonReq, trailingSemicolonUrl, token)).toBe(true);

  // A value containing "=" (e.g. base64-padded) -- only the first "=" should split name from value.
  const { req: valueWithEqualsReq, url: valueWithEqualsUrl } = authReq({ cookie: `aiqa_token=${token}==` });
  expect(isAuthorizedRequest(valueWithEqualsReq, valueWithEqualsUrl, `${token}==`)).toBe(true);
});

// Phase 3 (docs/architecture/agent-work-ledger-plan.md Section 3): principal tokens
// (src/core/principals.ts, scheme `aiqa_pat_...`) are deliberately NOT wired into this server's
// HTTP auth this phase -- isAuthorizedRequest only ever compares against the server's own shared
// token. A syntactically valid principal-token-shaped value presented as if it were the shared
// token must still be rejected exactly like any other wrong guess.
test("isAuthorizedRequest rejects a syntactically valid aiqa_pat_-shaped token that doesn't match the server's shared token", () => {
  const sharedToken = "s3cr3t-token";
  const principalShapedToken = "aiqa_pat_" + "a".repeat(43);

  const { req: headerReq, url: headerUrl } = authReq({ "X-Aiqa-Token": principalShapedToken });
  expect(isAuthorizedRequest(headerReq, headerUrl, sharedToken)).toBe(false);

  const { req: cookieReq, url: cookieUrl } = authReq({ cookie: `aiqa_token=${principalShapedToken}` });
  expect(isAuthorizedRequest(cookieReq, cookieUrl, sharedToken)).toBe(false);
});
