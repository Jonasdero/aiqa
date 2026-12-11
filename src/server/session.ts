import crypto from "node:crypto";
import type { ServerConfig } from "./service-mode";
import { constantTimeEqual, sha256Hex } from "../core/crypto";

// Stateless signed session cookie + double-submit CSRF, node:crypto only (HMAC-SHA256) -- no new
// dependency. Cookie value format: `base64url(JSON payload) + "." + base64url(HMAC-SHA256
// signature over the base64url payload, keyed by cfg.sessionSecret)`.

export interface SessionPayload {
  principalId: string | null;
  actor: string;
  iat: number;
  exp: number;
  csrfHash: string;
  // Present only for a PAT-backed session (principalId !== null): identifies which
  // principal_tokens row backed this session, so authenticateRequest can re-check that specific
  // token's live revoked/expired status on every request without ever storing the raw secret.
  tokenId?: string;
}

const SESSION_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

// Logout denylist: csrfHash (random per session, signed into the payload) -> session expiry.
// shortcut: in-memory and single-process, so a restart forgets it and a second server process
// does not share it; upgrade to a store-backed denylist if sessions must survive either.
const revokedSessions = new Map<string, number>();

export function revokeSession(session: SessionPayload): void {
  const now = Date.now();
  for (const [id, exp] of revokedSessions) if (exp <= now) revokedSessions.delete(id);
  revokedSessions.set(session.csrfHash, session.exp);
}

function sessionCookieName(cfg: ServerConfig): string {
  return cfg.allowInsecureCookies ? "aiqa_session" : "__Host-aiqa_session";
}

function csrfCookieName(cfg: ServerConfig): string {
  return cfg.allowInsecureCookies ? "aiqa_csrf" : "__Host-aiqa_csrf";
}

function sign(payloadB64: string, secret: Buffer): string {
  return crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key === name) return value;
  }
  return null;
}

// SameSite=Lax, not Strict: a Tailscale-hostname top-level navigation (e.g. clicking a link to the
// app from another site, or opening it fresh) is a top-level GET navigation that a Strict cookie
// would drop, breaking sign-in on first load.
function cookieAttrs(cfg: ServerConfig, maxAgeSec: number, httpOnly: boolean): string {
  const parts = [`Path=/`, `Max-Age=${maxAgeSec}`, `SameSite=Lax`];
  if (httpOnly) parts.push("HttpOnly");
  if (!cfg.allowInsecureCookies) parts.push("Secure");
  return parts.join("; ");
}

export function issueSession(
  cfg: ServerConfig,
  p: { principalId: string | null; actor: string; tokenId?: string }
): { setCookies: string[]; csrfToken: string } {
  const csrfToken = crypto.randomBytes(32).toString("base64url");
  const csrfHash = sha256Hex(csrfToken);
  const iat = Date.now();
  const exp = iat + SESSION_TTL_MS;
  const payload: SessionPayload = {
    principalId: p.principalId,
    actor: p.actor,
    iat,
    exp,
    csrfHash,
    ...(p.tokenId ? { tokenId: p.tokenId } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = sign(payloadB64, cfg.sessionSecret);
  const cookieValue = `${payloadB64}.${signature}`;

  const maxAgeSec = SESSION_TTL_MS / 1000;
  const sessionCookie = `${sessionCookieName(cfg)}=${cookieValue}; ${cookieAttrs(cfg, maxAgeSec, true)}`;
  // CSRF cookie carries the raw token (not the hash) -- the hash lives only inside the signed
  // session payload above. It's NOT HttpOnly: the UI must be able to read it via document.cookie
  // to echo it back in the X-Aiqa-Csrf header (the double-submit pattern).
  const csrfCookie = `${csrfCookieName(cfg)}=${csrfToken}; ${cookieAttrs(cfg, maxAgeSec, false)}`;
  return { setCookies: [sessionCookie, csrfCookie], csrfToken };
}

export function verifySession(cookieHeader: string | null, cfg: ServerConfig): SessionPayload | null {
  try {
    const raw = readCookie(cookieHeader, sessionCookieName(cfg));
    if (!raw) return null;
    const dotIdx = raw.lastIndexOf(".");
    if (dotIdx === -1) return null;
    const payloadB64 = raw.slice(0, dotIdx);
    const signature = raw.slice(dotIdx + 1);
    const expected = sign(payloadB64, cfg.sessionSecret);
    if (!constantTimeEqual(signature, expected)) return null;

    const json = Buffer.from(payloadB64, "base64url").toString("utf8");
    const payload = JSON.parse(json) as Partial<SessionPayload>;
    if (typeof payload !== "object" || payload === null) return null;
    if (typeof payload.exp !== "number" || Date.now() > payload.exp) return null;
    if (typeof payload.iat !== "number") return null;
    if (typeof payload.actor !== "string" || typeof payload.csrfHash !== "string") return null;
    if (payload.principalId !== null && typeof payload.principalId !== "string") return null;
    if (payload.tokenId !== undefined && typeof payload.tokenId !== "string") return null;
    if (revokedSessions.has(payload.csrfHash)) return null;
    return payload as SessionPayload;
  } catch {
    // Never throw -- any parse failure, signature mismatch, or malformed shape is just "no
    // session".
    return null;
  }
}

// Double-submit CSRF check: the header must match the CSRF cookie (defeats cross-site forms that
// can't read cookies), AND its hash must match the hash signed into the session payload (closes
// the double-submit weakness -- an attacker who plants a cookie on a victim's browser can't forge
// a session whose signed csrfHash matches without knowing the server's HMAC key, since csrfHash
// lives inside the signed payload, not just the cookie).
export function verifyCsrf(req: Request, session: SessionPayload, cfg: ServerConfig): boolean {
  const header = req.headers.get("X-Aiqa-Csrf");
  if (!header) return false;
  const cookieValue = readCookie(req.headers.get("cookie"), csrfCookieName(cfg));
  if (!cookieValue) return false;
  if (!constantTimeEqual(header, cookieValue)) return false;
  return sha256Hex(header) === session.csrfHash;
}

export function clearSessionCookies(cfg: ServerConfig): string[] {
  // Attributes must mirror the issuing cookie exactly (Path/Secure/SameSite/HttpOnly/name prefix)
  // -- a browser silently no-ops a Set-Cookie clear whose attributes don't match the cookie it's
  // meant to expire.
  const expiredAttrs = (httpOnly: boolean) => {
    const parts = ["Path=/", "Max-Age=0", "SameSite=Lax"];
    if (httpOnly) parts.push("HttpOnly");
    if (!cfg.allowInsecureCookies) parts.push("Secure");
    return parts.join("; ");
  };
  return [`${sessionCookieName(cfg)}=; ${expiredAttrs(true)}`, `${csrfCookieName(cfg)}=; ${expiredAttrs(false)}`];
}
