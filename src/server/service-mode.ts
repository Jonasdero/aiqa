import fs from "node:fs";
import crypto from "node:crypto";
import { serviceModeEnabled } from "../core/context";
import { sha256Hex } from "../core/crypto";
import { redactValue } from "../core/redact";

// Phase 5 (docs/architecture/agent-work-ledger-plan.md): centralizes every environment-driven
// piece of server configuration behind one fail-fast resolver, so `src/server/server.ts` never
// reads process.env directly for anything security-relevant.

export type ServerMode = "local" | "service";

export interface ServerConfig {
  mode: ServerMode;
  bindAddress: string;
  allowedOrigins: readonly string[];
  trustedProxyIps: ReadonlySet<string>;
  trustTailscaleHeaders: boolean;
  maxJsonBytes: number;
  maxEvidenceBytes: number;
  sessionSecret: Buffer;
  bootstrapTokenHash: string | null;
  allowInsecureCookies: boolean;
}

const DEFAULT_TRUSTED_PROXY_IPS = new Set(["127.0.0.1", "::1"]);
const MAX_JSON_BYTES = 1024 * 1024; // 1 MiB
const MAX_EVIDENCE_BYTES = 25 * 1024 * 1024; // 25 MiB
const MIN_SESSION_SECRET_BYTES = 32;

function resolveMode(opts: { mode?: ServerMode }): ServerMode {
  if (opts.mode === "service") {
    // Single source of truth going forward: every downstream caller (including
    // src/core/context.ts's own serviceModeEnabled()/localHumanContext()) must agree service mode
    // is on, so we set the env var directly rather than threading a parallel "mode" value through
    // every layer.
    process.env.AIQA_SERVICE_MODE = "1";
    return "service";
  }
  if (opts.mode === "local") {
    if (serviceModeEnabled()) {
      throw new Error(
        "Cannot start in --mode local: AIQA_SERVICE_MODE is set in the environment. Unset it or pass --mode service."
      );
    }
    return "local";
  }
  return serviceModeEnabled() ? "service" : "local";
}

function parseAllowedOrigins(mode: ServerMode): readonly string[] {
  if (mode === "local") return [];
  const raw = process.env.AIQA_ALLOWED_ORIGINS ?? "";
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (list.length === 0) {
    throw new Error(
      'Service mode requires AIQA_ALLOWED_ORIGINS to be set to a non-empty comma-separated list of allowed origins (e.g. "https://foo.example,https://bar.example").'
    );
  }
  return list;
}

function resolveAllowInsecureCookies(mode: ServerMode): boolean {
  if (mode === "local") return false;
  const publicUrl = process.env.AIQA_PUBLIC_URL ?? "";
  const allowInsecure = process.env.AIQA_ALLOW_INSECURE_COOKIES === "1";
  if (publicUrl.startsWith("https://")) return false;
  if (allowInsecure) {
    // Loud, stderr-only (never stdout), never printed in local mode -- this is a deliberate,
    // explicit opt-out of Secure/`__Host-` cookie protection.
    console.error(
      "[aiqa] WARNING: AIQA_ALLOW_INSECURE_COOKIES=1 is set -- session/CSRF cookies will be issued " +
        "without Secure or __Host- protection. This is only safe for local testing over plain HTTP."
    );
    return true;
  }
  throw new Error(
    "Service mode requires either AIQA_PUBLIC_URL starting with \"https://\" or " +
      "AIQA_ALLOW_INSECURE_COOKIES=1 to be set explicitly. Without HTTPS, Secure and __Host- cookies " +
      "silently fail to be set by the browser, breaking sessions. Terminate TLS in front of aiqa " +
      "(e.g. `tailscale serve --https=443 <port>`) and set AIQA_PUBLIC_URL=https://<your-host>, or " +
      "explicitly accept the risk for local testing with AIQA_ALLOW_INSECURE_COOKIES=1."
  );
}

const LOOPBACK_BIND_ADDRESSES = new Set(["127.0.0.1", "::1", "localhost"]);

function resolveBindAddress(mode: ServerMode): string {
  const bind = process.env.AIQA_BIND_ADDRESS ?? "127.0.0.1";
  // Local mode trusts a loopback Host header, so any non-loopback bind would let a network peer
  // spoof one and receive the token cookie.
  if (mode === "local" && !LOOPBACK_BIND_ADDRESSES.has(bind)) {
    throw new Error(
      `AIQA_BIND_ADDRESS=${bind} is not allowed in local mode (loopback-only: 127.0.0.1, ::1, localhost). Pass --mode service to bind beyond loopback.`
    );
  }
  if (bind === "0.0.0.0") {
    console.error(
      "[aiqa] WARNING: AIQA_BIND_ADDRESS=0.0.0.0 exposes this server on all network interfaces, not just loopback/Tailscale. Ensure AIQA_ALLOWED_ORIGINS and any firewalling are configured correctly."
    );
  }
  return bind;
}

function resolveTrustedProxyIps(): ReadonlySet<string> {
  const raw = process.env.AIQA_TRUSTED_PROXY_IPS;
  if (!raw) return DEFAULT_TRUSTED_PROXY_IPS;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return new Set(list);
}

// Deliberately simple, exact-match check (no truthy-string convention like serviceModeEnabled's) --
// this is a narrow, security-sensitive opt-in, not a general on/off env flag.
function resolveTrustTailscaleHeaders(): boolean {
  const raw = (process.env.AIQA_TRUST_TAILSCALE_HEADERS ?? "").trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function resolveSessionSecret(): Buffer {
  const file = process.env.AIQA_SESSION_SECRET_FILE;
  if (file) {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8").trim();
    } catch {
      throw new Error(`AIQA_SESSION_SECRET_FILE (${file}) could not be read.`);
    }
    if (!content) throw new Error(`AIQA_SESSION_SECRET_FILE (${file}) is empty.`);
    const secret = Buffer.from(content, "utf8");
    if (secret.length < MIN_SESSION_SECRET_BYTES) {
      throw new Error(`AIQA_SESSION_SECRET_FILE (${file}) must hold at least ${MIN_SESSION_SECRET_BYTES} bytes.`);
    }
    return secret;
  }
  // No file configured: a fresh random secret is generated for this process only. Every
  // previously issued session cookie is invalidated on process restart -- set
  // AIQA_SESSION_SECRET_FILE to a persisted secret if that's undesirable.
  return crypto.randomBytes(32);
}

function resolveBootstrapTokenHash(mode: ServerMode): string | null {
  if (mode === "local") return null;
  const file = process.env.AIQA_BOOTSTRAP_TOKEN_FILE;
  if (!file) return null;
  let content: string;
  try {
    content = fs.readFileSync(file, "utf8").trim();
  } catch {
    throw new Error(`AIQA_BOOTSTRAP_TOKEN_FILE (${file}) could not be read.`);
  }
  if (!content) throw new Error(`AIQA_BOOTSTRAP_TOKEN_FILE (${file}) is empty.`);
  return sha256Hex(content);
}

export function resolveServerConfig(opts: { mode?: ServerMode }): ServerConfig {
  const mode = resolveMode(opts);
  const allowedOrigins = parseAllowedOrigins(mode);
  const allowInsecureCookies = resolveAllowInsecureCookies(mode);
  const bindAddress = resolveBindAddress(mode);
  const trustedProxyIps = resolveTrustedProxyIps();
  const trustTailscaleHeaders = resolveTrustTailscaleHeaders();
  const sessionSecret = resolveSessionSecret();
  const bootstrapTokenHash = resolveBootstrapTokenHash(mode);

  return {
    mode,
    bindAddress,
    allowedOrigins,
    trustedProxyIps,
    trustTailscaleHeaders,
    maxJsonBytes: MAX_JSON_BYTES,
    maxEvidenceBytes: MAX_EVIDENCE_BYTES,
    sessionSecret,
    bootstrapTokenHash,
    allowInsecureCookies,
  };
}

// Applied to every response, success or error. Cache-Control is deliberately NOT set here -- it's
// applied per-response-class in server.ts (`no-store` scoped to `/api/` and `/auth/` paths only),
// since static assets (`/`, `/app.js`, `/styles.css`) must stay cacheable exactly as they are
// today; bundling that decision into this function would force every static response through the
// same no-store policy as the dynamic API surface.
export function securityHeaders(cfg: ServerConfig): Record<string, string> {
  const headers: Record<string, string> = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    // style-src allows 'unsafe-inline' because the board UI sets inline `style="width:${pct}%"`-
    // style attributes via innerHTML (src/server/ui/util.ts / main.ts) with server-controlled
    // numeric/color values, never user-controlled HTML. script-src stays 'self' with no
    // unsafe-inline -- index.html/app.js have no inline scripts, so keep this one tight.
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  };
  if (cfg.mode === "service" && !cfg.allowInsecureCookies) {
    headers["Strict-Transport-Security"] = "max-age=15552000; includeSubDomains";
  }
  return headers;
}

export function redactForLog(value: unknown, depth = 0): unknown {
  return redactValue(value, { maxDepth: Math.max(0, 6 - depth) });
}

function firstXff(raw: string | null): string | null {
  if (!raw) return null;
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

function sanitizeLogin(raw: string | null): string | null {
  if (!raw) return null;
  const stripped = raw.replace(/[\r\n]/g, "").slice(0, 256);
  return stripped.length > 0 ? stripped : null;
}

// CRITICAL invariant: this is the ONLY function anywhere in src/server/ (excluding src/server/ui/)
// permitted to read x-forwarded-* or tailscale-* headers -- see the source-grep regression test in
// test/server/service-mode.test.ts. The returned `tailscaleLogin` is DISPLAY-ONLY: it must never by
// itself establish auth, mint a session, or grant a scope; a caller may use it only to label an
// ALREADY-authenticated session/token's actor for logging/audit (as `"ts:" + login`), never to
// authenticate the request itself.
export function forwardedView(
  req: Request,
  server: import("bun").Server<undefined>,
  cfg: ServerConfig
): { clientIp: string | null; tailscaleLogin: string | null; proxied: boolean } {
  const peer = server.requestIP(req);
  const proxied = cfg.trustTailscaleHeaders && peer !== null && cfg.trustedProxyIps.has(peer.address);
  if (!proxied) {
    return { clientIp: peer?.address ?? null, tailscaleLogin: null, proxied: false };
  }
  const clientIp = firstXff(req.headers.get("x-forwarded-for")) ?? peer.address;
  const tailscaleLogin = sanitizeLogin(req.headers.get("tailscale-user-login"));
  return { clientIp, tailscaleLogin, proxied: true };
}
