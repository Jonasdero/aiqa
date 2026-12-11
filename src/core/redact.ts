const REDACTED = "[REDACTED]";
const DEPTH_LIMIT = "[REDACTED:depth-limit]";
const OMIT = Symbol("redact.omit");

export type RedactKeyAction = "mask" | "omit" | "ignore";

export interface RedactOptions {
  keyAware?: boolean;
  maxDepth?: number;
  secretKeyAction?: RedactKeyAction;
  allowTopLevelKeys?: readonly string[];
  preserveTopLevelKeys?: readonly string[];
  literalSecrets?: readonly string[];
}

const DEFAULT_MAX_DEPTH = 8;

const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const COOKIE_HEADER = /\b(Set-Cookie|Cookie)\s*:\s*[^\r\n]+/gi;
const AUTHORIZATION_BEARER = /\b(Authorization\s*[:=]\s*)Bearer\s+[^\s"',;)]+/gi;
const AUTHORIZATION_HEADER = /\b(Authorization\s*[:=]\s*)[^\r\n]+/gi;
const API_KEY_HEADER = /\b((?:X-)?API[-_ ]?Key\s*[:=]\s*)[^\r\n]+/gi;
const BEARER_TOKEN = /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi;
const JWT_TOKEN = /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{2,}\b/g;
const GOOGLE_REFRESH_TOKEN = /\b1\/\/[A-Za-z0-9_-]{20,}\b/g;
const AIQA_TOKEN = /\b(aiqa_(?:pat|lease)_)[A-Za-z0-9_-]+\b/g;
const OPAQUE_API_TOKEN = /\b(?:api_|rt_)[A-Za-z0-9_-]{20,}\b/gi;
const LINEAR_TOKEN = /\blin_(?:api|oauth)_[A-Za-z0-9_-]{16,}\b/gi;
const SECRET_ASSIGNMENT =
  /(^|[^A-Za-z0-9_])([A-Za-z_][A-Za-z0-9_-]*)(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;)}\]]+)/g;

const VALUE_PATTERNS: RegExp[] = [
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bxox(?:b|p|a|r|s)-[A-Za-z0-9-]{20,}\b/g,
  /\bxapp-[A-Za-z0-9-]{20,}\b/g,
  GOOGLE_REFRESH_TOKEN,
  JWT_TOKEN,
  OPAQUE_API_TOKEN,
  LINEAR_TOKEN,
];

const SENSITIVE_HEADER_KEYS = new Set([
  "authorization",
  "cookie",
  "set_cookie",
  "x_api_key",
  "x_aiqa_token",
  "x_aiqa_csrf",
]);

function normalizedKey(key: string): string {
  return key
    .replace(/([a-z0-9])([A-Z])(?=[a-z])/g, "$1_$2")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function isSensitiveHeaderKey(key: string): boolean {
  return SENSITIVE_HEADER_KEYS.has(normalizedKey(key));
}

function isHeuristicSecretKey(key: string): boolean {
  const normalized = normalizedKey(key);
  const compact = key.toLowerCase().replace(/[^a-z0-9]+/g, "");
  return (
    normalized === "api_key" ||
    normalized === "access_key" ||
    normalized === "secret_key" ||
    normalized === "private_key" ||
    normalized === "refresh_token" ||
    normalized === "access_token" ||
    normalized === "token" ||
    normalized === "secret" ||
    normalized.startsWith("aws_") ||
    normalized.endsWith("_token") ||
    normalized.endsWith("_secret") ||
    normalized.endsWith("_key") ||
    normalized.endsWith("_password") ||
    normalized.includes("api_key") ||
    compact === "key"
  );
}

function secretAssignmentKey(key: string): boolean {
  const normalized = normalizedKey(key);
  return normalized === "authorization" || normalized === "cookie" || normalized === "set_cookie" ||
    normalized === "password" || normalized === "secret" || normalized === "token" ||
    normalized === "api_key" || normalized === "access_key" || normalized === "private_key" ||
    normalized === "refresh_token" || normalized === "access_token" || normalized.endsWith("_token") ||
    normalized.endsWith("_secret") || normalized.endsWith("_key") || normalized.endsWith("_password") ||
    normalized.startsWith("aws_") || normalized === "database_url";
}

function assignmentValue(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

function looksSecretShaped(value: string, quoted = false): boolean {
  if (value.length < 8) return false;
  if (quoted && value.length >= 16 && /\s/.test(value)) return true;
  const classes = [/[a-zA-Z]/, /\d/, /[-_!@#$%^&*()[\]{};'+="|<>/?`~.]/].filter((pattern) => pattern.test(value)).length;
  return classes >= 2;
}

function shouldMaskSecretField(key: string, value: string, quoted = false): boolean {
  if (isSensitiveHeaderKey(key)) return true;
  if (!secretAssignmentKey(key) || value.length === 0) return false;
  return looksSecretShaped(value, quoted);
}

export function redactString(input: string, literalSecrets: readonly string[] = []): string {
  let output = input;
  for (const secret of literalSecrets) {
    if (secret) output = output.replaceAll(secret, REDACTED);
  }
  // Every pattern below needs >=8 chars to ever produce a visible redaction (the
  // tightest are URL_CREDENTIALS "a://a:a@", COOKIE_HEADER "Cookie:x", and
  // API_KEY_HEADER "APIKey:x" — all exactly 8). A future contributor adding a
  // shorter pattern must revisit this constant.
  if (output.length < 8) return output;
  output = output.replace(PRIVATE_KEY_BLOCK, REDACTED);
  output = output.replace(URL_CREDENTIALS, "$1[REDACTED]@");
  output = output.replace(COOKIE_HEADER, "$1: [REDACTED]");
  output = output.replace(AUTHORIZATION_BEARER, "$1Bearer [REDACTED]");
  output = output.replace(AUTHORIZATION_HEADER, "$1[REDACTED]");
  output = output.replace(API_KEY_HEADER, "$1[REDACTED]");
  output = output.replace(BEARER_TOKEN, "Bearer [REDACTED]");
  output = output.replace(SECRET_ASSIGNMENT, (_match, boundary: string, key: string, sep: string, rawValue: string) => {
    const value = assignmentValue(rawValue);
    const quote = rawValue[0] === rawValue.at(-1) && (rawValue[0] === '"' || rawValue[0] === "'") ? rawValue[0] : "";
    if (!shouldMaskSecretField(key, value, quote !== "")) return `${boundary}${key}${sep}${rawValue}`;
    return `${boundary}${key}${sep}${quote}${REDACTED}${quote}`;
  });
  output = output.replace(AIQA_TOKEN, "$1[REDACTED]");
  for (const pattern of VALUE_PATTERNS) output = output.replace(pattern, REDACTED);
  return output;
}

function redactWalk(
  value: unknown,
  options: Required<RedactOptions>,
  depth: number,
  seen: WeakSet<object>,
  key?: string
): unknown | typeof OMIT {
  const allowTopLevel = key !== undefined && depth === 1 && options.allowTopLevelKeys.includes(key);
  const preserveTopLevel = key !== undefined && depth === 1 && options.preserveTopLevelKeys.includes(key);
  if (allowTopLevel || preserveTopLevel) return value;
  const sensitiveKey = options.keyAware && key !== undefined && isSensitiveHeaderKey(key);
  const heuristicSecretKey = options.keyAware && key !== undefined && isHeuristicSecretKey(key);
  if (sensitiveKey || heuristicSecretKey) {
    if (sensitiveKey) {
      if (options.secretKeyAction === "omit") return OMIT;
      if (options.secretKeyAction === "ignore") return value;
      return Array.isArray(value) ? value.map(() => REDACTED) : REDACTED;
    }
    if (typeof value === "string" && shouldMaskSecretField(key, value)) {
      if (options.secretKeyAction === "omit") return OMIT;
      if (options.secretKeyAction !== "ignore") return REDACTED;
    }
    if (options.secretKeyAction === "omit" && typeof value !== "string") return OMIT;
    if (options.secretKeyAction === "ignore") return value;
  }
  if (typeof value === "string") return redactString(value, options.literalSecrets);
  if (value === null || typeof value !== "object") return value;
  if (depth > options.maxDepth) return DEPTH_LIMIT;
  if (seen.has(value)) return "[REDACTED:cycle]";
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value
      .map((item) => redactWalk(item, options, depth + 1, seen))
      .filter((item) => item !== OMIT);
    seen.delete(value);
    return out;
  }
  const out: Record<string, unknown> = {};
  for (const [childKey, childValue] of Object.entries(value as Record<string, unknown>)) {
    const redacted = redactWalk(childValue, options, depth + 1, seen, childKey);
    if (redacted !== OMIT) out[childKey] = redacted;
  }
  seen.delete(value);
  return out;
}

export function redactValue<T>(value: T, options: RedactOptions = {}): T {
  const resolved: Required<RedactOptions> = {
    keyAware: options.keyAware ?? true,
    maxDepth: options.maxDepth ?? DEFAULT_MAX_DEPTH,
    secretKeyAction: options.secretKeyAction ?? "mask",
    allowTopLevelKeys: options.allowTopLevelKeys ?? [],
    preserveTopLevelKeys: options.preserveTopLevelKeys ?? [],
    literalSecrets: options.literalSecrets ?? [],
  };
  return redactWalk(value, resolved, 0, new WeakSet<object>()) as T;
}

export function redactJsonText(text: string, options: RedactOptions = {}): string {
  try {
    const parsed = JSON.parse(text) as unknown;
    const redacted = redactValue(parsed, options);
    return JSON.stringify(redacted) === JSON.stringify(parsed) ? text : JSON.stringify(redacted);
  } catch {
    return redactString(text, options.literalSecrets);
  }
}

export function redactHeaders(headers: Headers | Iterable<[string, unknown]> | Record<string, unknown>): Record<string, unknown> {
  const entries: Array<[string, unknown]> =
    typeof Headers !== "undefined" && headers instanceof Headers
      ? [...headers.entries()]
      : Symbol.iterator in Object(headers)
        ? [...(headers as Iterable<[string, unknown]>)]
        : Object.entries(headers as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, value] of entries) {
    if (isSensitiveHeaderKey(key)) {
      out[key] = Array.isArray(value) ? value.map(() => REDACTED) : REDACTED;
    } else if (typeof value === "string") {
      out[key] = isHeuristicSecretKey(key) && looksSecretShaped(value) ? REDACTED : redactString(value);
    } else {
      out[key] = redactValue(value, { keyAware: false });
    }
  }
  return out;
}
