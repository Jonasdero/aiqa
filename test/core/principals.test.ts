import { test, expect, beforeEach, afterEach, spyOn } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import {
  authenticateToken,
  createPrincipal,
  disablePrincipal,
  getPrincipal,
  listPrincipals,
  listTokens,
  mintToken,
  revokeToken,
  MAX_TOKEN_TTL_MS,
  TOKEN_SCHEME,
  __internal,
} from "../../src/core/principals";
import { sha256Hex } from "../../src/core/crypto";
import { ZONE_WILDCARD } from "../../src/core/context";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-principals-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function futureIso(days: number): string {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
}

test("createPrincipal allocates a readable, incrementing id", () => {
  const a = createPrincipal({ name: "alice", type: "human" });
  const b = createPrincipal({ name: "bob", type: "agent" });
  expect(a.id).toMatch(/^PRIN-\d{4}$/);
  expect(b.id).toMatch(/^PRIN-\d{4}$/);
  expect(a.id).not.toBe(b.id);
});

test("createPrincipal rejects a duplicate name with a readable error, not a raw SQLite error", () => {
  createPrincipal({ name: "alice", type: "human" });
  expect(() => createPrincipal({ name: "alice", type: "agent" })).toThrow('Principal "alice" already exists');
});

test("createPrincipal rejects an invalid type", () => {
  expect(() =>
    createPrincipal({ name: "carol", type: "robot" as unknown as "human" })
  ).toThrow();
});

test("listPrincipals/getPrincipal/disablePrincipal round-trip", () => {
  const p = createPrincipal({ name: "dave", type: "service" });
  expect(listPrincipals().map((x) => x.id)).toContain(p.id);
  expect(getPrincipal(p.id)?.name).toBe("dave");
  expect(getPrincipal("PRIN-9999")).toBeNull();

  const disabled = disablePrincipal(p.id);
  expect(disabled.disabledAt).not.toBeNull();
  // Idempotent: disabling an already-disabled principal doesn't move the timestamp.
  const disabledAgain = disablePrincipal(p.id, new Date(Date.now() + 1000).toISOString());
  expect(disabledAgain.disabledAt).toBe(disabled.disabledAt);
});

test("mintToken produces a raw token starting with the token scheme", () => {
  const principal = createPrincipal({ name: "erin", type: "human" });
  const { rawToken } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  expect(rawToken.startsWith(TOKEN_SCHEME)).toBe(true);
});

test("mintToken's raw token never appears in principal_tokens rows, events rows, or listTokens output", () => {
  const principal = createPrincipal({ name: "frank", type: "human" });
  const { rawToken, record } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });

  const db = getDb();
  const tokenRows = db.query("SELECT * FROM principal_tokens").all();
  expect(JSON.stringify(tokenRows)).not.toContain(rawToken);

  const eventRows = db.query("SELECT * FROM events").all();
  expect(JSON.stringify(eventRows)).not.toContain(rawToken);

  const listed = listTokens(principal.id);
  expect(JSON.stringify(listed)).not.toContain(rawToken);
  expect(record.id).toBeTruthy(); // TokenRecord structurally has no rawToken/hash field
});

test("mintToken's token_hash equals sha256Hex(rawToken)", () => {
  const principal = createPrincipal({ name: "grace", type: "human" });
  const { rawToken, record } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const db = getDb();
  const row = db.query("SELECT token_hash FROM principal_tokens WHERE id = ?").get(record.id) as {
    token_hash: string;
  };
  expect(row.token_hash).toBe(sha256Hex(rawToken));
});

test("mintToken's token_prefix matches the shared tokenPrefixOf derivation and is a substring of the raw token", () => {
  const principal = createPrincipal({ name: "heidi", type: "human" });
  const { rawToken, record } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  expect(record.tokenPrefix).toBe(__internal.tokenPrefixOf(rawToken) as string);
  expect(rawToken.slice(TOKEN_SCHEME.length)).toContain(record.tokenPrefix);
});

test("mintToken rejects an unknown scope string", () => {
  const principal = createPrincipal({ name: "ivan", type: "human" });
  expect(() =>
    mintToken({
      principalId: principal.id,
      scopes: ["not:a:real:scope" as unknown as "task:read"],
      zones: ["local"],
      expiresAt: futureIso(1),
    })
  ).toThrow();
});

test("mintToken rejects an empty zones array", () => {
  const principal = createPrincipal({ name: "judy", type: "human" });
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: [], expiresAt: futureIso(1) })
  ).toThrow();
});

test("mintToken rejects a zones array containing an empty-string entry", () => {
  const principal = createPrincipal({ name: "judy-empty-zone", type: "human" });
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: [""], expiresAt: futureIso(1) })
  ).toThrow(/empty string/i);
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local", ""], expiresAt: futureIso(1) })
  ).toThrow(/empty string/i);
});

// Phase 10 (commit 4): mint-time zone validation is the ONE enforcement point (see parseZones'
// comment in src/core/principals.ts for why read-time filtering would add nothing) -- these three
// tests lock in the three legal shapes: an unknown slug rejected, the wildcard grant accepted, and
// a real ZONES member accepted.
test("mintToken rejects an unknown zone slug", () => {
  const principal = createPrincipal({ name: "zone-unknown", type: "human" });
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["not-a-real-zone"], expiresAt: futureIso(1) })
  ).toThrow(/unknown zone/i);
});

test("mintToken accepts the ZONE_WILDCARD grant", () => {
  const principal = createPrincipal({ name: "zone-wildcard", type: "human" });
  const { record } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: [ZONE_WILDCARD],
    expiresAt: futureIso(1),
  });
  expect(record.zones).toEqual([ZONE_WILDCARD]);
});

test("mintToken accepts a real ZONES slug", () => {
  const principal = createPrincipal({ name: "zone-team-a", type: "human" });
  const { record } = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["team-a"],
    expiresAt: futureIso(1),
  });
  expect(record.zones).toEqual(["team-a"]);
});

// Phase 10 (commit 4): parseZones (private) is exercised indirectly via listTokens, mirroring the
// authenticateToken F8 test above's hand-inserted-row pattern -- an unknown zone slug that somehow
// landed in a stored token row (pre-dating mint-time validation, or hand DB surgery) must still
// round-trip UNCHANGED through a read, never silently filtered or rewritten.
test("parseZones (via listTokens) returns an unknown zone slug unchanged, unlike parseScopes' scope filtering", () => {
  const principal = createPrincipal({ name: "zone-stray", type: "human" });
  const rawToken = TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
  const prefix = __internal.tokenPrefixOf(rawToken) as string;
  const db = getDb();
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9301',9301,$principal_id,$prefix,$hash,$scopes,$zones,$expires_at,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({
    $principal_id: principal.id,
    $prefix: prefix,
    $hash: sha256Hex(rawToken),
    $scopes: JSON.stringify(["task:read"]),
    $zones: JSON.stringify(["local", "a-stray-unknown-zone"]),
    $expires_at: futureIso(1),
  });

  const listed = listTokens(principal.id);
  const row = listed.find((t) => t.id === "PTOK-9301");
  expect(row?.zones).toEqual(["local", "a-stray-unknown-zone"]);
});

test("mintToken rejects a missing/invalid expiresAt", () => {
  const principal = createPrincipal({ name: "kevin", type: "human" });
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: "not-a-date" })
  ).toThrow(/valid ISO-8601/i);
});

test("mintToken rejects a past expiresAt", () => {
  const principal = createPrincipal({ name: "linda", type: "human" });
  const past = new Date(Date.now() - 1000).toISOString();
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: past })
  ).toThrow(/future/i);
});

test("mintToken rejects an expiresAt more than 30 days out", () => {
  const principal = createPrincipal({ name: "mallory", type: "human" });
  const tooFar = new Date(Date.now() + MAX_TOKEN_TTL_MS + 24 * 60 * 60 * 1000).toISOString();
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: tooFar })
  ).toThrow(/30-day/i);
});

test("mintToken rejects minting for a disabled principal", () => {
  const principal = createPrincipal({ name: "nathan", type: "human" });
  disablePrincipal(principal.id);
  expect(() =>
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: futureIso(1) })
  ).toThrow(/disabled/i);
});

// FIX F-E: mintToken is synchronous, so wrapping two already-completed calls in
// Promise.all(Promise.resolve(...)) does not race anything -- both calls finish sequentially
// before either Promise.resolve executes. This test only proves two sequential mints for the same
// principal get distinct ids/tokens (allocateWithRetry's collision handling itself is exercised
// indirectly, not raced). A genuine concurrent-mint race isn't reachable without separate
// processes/subprocesses; see test/core/mutation.concurrency.test.ts for this repo's precedent on
// how real cross-process races are tested.
test("two sequential mints for the same principal get distinct ids and raw tokens", () => {
  const principal = createPrincipal({ name: "olga", type: "human" });
  const a = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: futureIso(1) });
  const b = mintToken({ principalId: principal.id, scopes: ["task:read"], zones: ["local"], expiresAt: futureIso(1) });
  expect(a.record.id).not.toBe(b.record.id);
  expect(a.rawToken).not.toBe(b.rawToken);
});

test("authenticateToken filters out an unknown scope string from a hand-inserted row (F8)", () => {
  const principal = createPrincipal({ name: "peter", type: "human" });
  const rawToken = TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
  const prefix = __internal.tokenPrefixOf(rawToken) as string;
  const db = getDb();
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9001',9001,$principal_id,$prefix,$hash,$scopes,$zones,$expires_at,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({
    $principal_id: principal.id,
    $prefix: prefix,
    $hash: sha256Hex(rawToken),
    $scopes: JSON.stringify(["task:read", "not:a:real:scope"]),
    $zones: JSON.stringify(["local"]),
    // FIX F-B: a NULL expires_at now means "already expired" (fail-closed) -- this fixture is
    // about scope-filtering, not expiry, so it needs a real future expiry to authenticate at all.
    $expires_at: futureIso(1),
  });

  const result = authenticateToken(rawToken);
  expect(result.ok).toBe(true);
  if (result.ok) {
    expect(result.context.scopes).toEqual(["task:read"]);
  }
});

test("authenticateToken returns unknown_token for a hand-inserted row with malformed scopes JSON", () => {
  const principal = createPrincipal({ name: "quinn", type: "human" });
  const rawToken = TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
  const prefix = __internal.tokenPrefixOf(rawToken) as string;
  const db = getDb();
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9002',9002,$principal_id,$prefix,$hash,$scopes,$zones,$expires_at,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({
    $principal_id: principal.id,
    $prefix: prefix,
    $hash: sha256Hex(rawToken),
    $scopes: "{not valid json",
    $zones: JSON.stringify(["local"]),
    // FIX F-B: this fixture is about malformed scopes JSON, not expiry -- needs a real future
    // expiry now that a NULL expires_at means "already expired".
    $expires_at: futureIso(1),
  });

  // Malformed scopes JSON on the matched row means parseScopes() returns null -> [] rather than
  // throwing; authentication itself still succeeds (the row legitimately matches by hash), just
  // with no scopes granted (fail-closed on the corrupted field, not a full auth rejection).
  const result = authenticateToken(rawToken);
  expect(result.ok).toBe(true);
  if (result.ok) expect(result.context.scopes).toEqual([]);
});

// FIX F-B regression: a NULL expires_at must be treated as already-expired (fail-closed), not as
// "never expires." Locks in the fix in src/core/principals.ts's authenticateToken -- without it
// (i.e. reverting to `matched.expires_at && matched.expires_at <= now`), this row would
// authenticate successfully instead of being rejected.
test("authenticateToken rejects a hand-inserted row with a NULL expires_at as expired (F-B fail-closed)", () => {
  const principal = createPrincipal({ name: "null-expiry", type: "human" });
  const rawToken = TOKEN_SCHEME + crypto.randomBytes(32).toString("base64url");
  const prefix = __internal.tokenPrefixOf(rawToken) as string;
  const db = getDb();
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9201',9201,$principal_id,$prefix,$hash,'["task:read"]','["local"]',NULL,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({
    $principal_id: principal.id,
    $prefix: prefix,
    $hash: sha256Hex(rawToken),
  });

  expect(authenticateToken(rawToken)).toEqual({ ok: false, reason: "expired" });
});

test("authenticateToken branch coverage: unknown, expired, revoked, principal_disabled, valid", () => {
  expect(authenticateToken("aiqa_pat_totallybogus12345678")).toEqual({ ok: false, reason: "unknown_token" });
  expect(authenticateToken("not-even-scheme-shaped")).toEqual({ ok: false, reason: "unknown_token" });

  const principal = createPrincipal({ name: "rachel", type: "human" });

  const expired = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const db = getDb();
  db.query("UPDATE principal_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(
    expired.record.id
  );
  expect(authenticateToken(expired.rawToken)).toEqual({ ok: false, reason: "expired" });

  const revokedMint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  revokeToken(revokedMint.record.id);
  expect(authenticateToken(revokedMint.rawToken)).toEqual({ ok: false, reason: "revoked" });

  const disabledPrincipalMint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  disablePrincipal(principal.id);
  expect(authenticateToken(disabledPrincipalMint.rawToken)).toEqual({ ok: false, reason: "principal_disabled" });

  const validPrincipal = createPrincipal({ name: "steve", type: "agent" });
  const validMint = mintToken({
    principalId: validPrincipal.id,
    scopes: ["task:read", "lease:claim"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const validResult = authenticateToken(validMint.rawToken);
  expect(validResult.ok).toBe(true);
  if (validResult.ok) {
    expect(validResult.context.principalId).toBe(validPrincipal.id);
    expect(validResult.context.actor).toBe("steve");
    expect(validResult.context.scopes).toEqual(["task:read", "lease:claim"]);
    expect(validResult.context.zones).toEqual(["local"]);
  }
});

test("authenticateToken deterministically returns 'expired' for a token that is both expired AND belongs to a disabled principal (expiry checked before principal_disabled)", () => {
  const principal = createPrincipal({ name: "tara", type: "human" });
  const mint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const db = getDb();
  db.query("UPDATE principal_tokens SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(mint.record.id);
  disablePrincipal(principal.id);
  expect(authenticateToken(mint.rawToken)).toEqual({ ok: false, reason: "expired" });
});

test("a token prefix collision (two rows sharing a token_prefix) still authenticates the correct row", () => {
  const principal = createPrincipal({ name: "ursula", type: "human" });
  // A genuine prefix collision requires both raw tokens to share the SAME first
  // TOKEN_PREFIX_LENGTH characters after the scheme (tokenPrefixOf derives the prefix from the
  // token's own content) -- constructed explicitly here rather than relying on chance.
  const sharedPrefix = "AAAAAAAA";
  const rawA = TOKEN_SCHEME + sharedPrefix + crypto.randomBytes(32).toString("base64url");
  const rawB = TOKEN_SCHEME + sharedPrefix + crypto.randomBytes(32).toString("base64url");
  expect(__internal.tokenPrefixOf(rawA)).toBe(sharedPrefix);
  expect(__internal.tokenPrefixOf(rawB)).toBe(sharedPrefix);
  const db = getDb();
  // FIX F-B: NULL expires_at now means "already expired" -- both fixtures need a real future
  // expiry, since this test is about prefix collision, not expiry.
  const expires = futureIso(1);
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9101',9101,$pid,$prefix,$hashA,'["task:read"]','["local"]',$expires,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({ $pid: principal.id, $prefix: sharedPrefix, $hashA: sha256Hex(rawA), $expires: expires });
  db.query(
    `INSERT INTO principal_tokens (id,seq,principal_id,token_prefix,token_hash,scopes,zones,expires_at,revoked_at,created_at)
     VALUES ('PTOK-9102',9102,$pid,$prefix,$hashB,'["task:update"]','["remote"]',$expires,NULL,'2020-01-01T00:00:00.000Z')`
  ).run({ $pid: principal.id, $prefix: sharedPrefix, $hashB: sha256Hex(rawB), $expires: expires });

  const resultA = authenticateToken(rawA);
  expect(resultA.ok).toBe(true);
  if (resultA.ok) expect(resultA.context.scopes).toEqual(["task:read"]);

  const resultB = authenticateToken(rawB);
  expect(resultB.ok).toBe(true);
  if (resultB.ok) expect(resultB.context.scopes).toEqual(["task:update"]);
});

test("revoke-then-remint: the FIRST token still authenticates to 'revoked' (not unknown_token, not ok) once revoked", () => {
  const principal = createPrincipal({ name: "victor", type: "human" });
  const first = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  revokeToken(first.record.id);
  expect(authenticateToken(first.rawToken)).toEqual({ ok: false, reason: "revoked" });
});

test("re-revoking an already-revoked token is idempotent: no throw, revoked_at unchanged", () => {
  const principal = createPrincipal({ name: "wendy", type: "human" });
  const mint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const first = revokeToken(mint.record.id);
  const second = revokeToken(mint.record.id, new Date(Date.now() + 5000).toISOString());
  expect(second.revokedAt).toBe(first.revokedAt);
});

test("authenticateToken uses crypto.timingSafeEqual", () => {
  const spy = spyOn(crypto, "timingSafeEqual");
  try {
    const principal = createPrincipal({ name: "xander", type: "human" });
    const mint = mintToken({
      principalId: principal.id,
      scopes: ["task:read"],
      zones: ["local"],
      expiresAt: futureIso(1),
    });
    authenticateToken(mint.rawToken);
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
});

test("no thrown error message across mint/revoke/authenticate contains token material", () => {
  const principal = createPrincipal({ name: "yolanda", type: "human" });
  const messages: string[] = [];

  try {
    mintToken({ principalId: principal.id, scopes: ["not:real" as unknown as "task:read"], zones: ["local"], expiresAt: futureIso(1) });
  } catch (err) {
    messages.push((err as Error).message);
  }
  try {
    mintToken({ principalId: principal.id, scopes: ["task:read"], zones: [], expiresAt: futureIso(1) });
  } catch (err) {
    messages.push((err as Error).message);
  }
  try {
    mintToken({ principalId: "PRIN-does-not-exist", scopes: ["task:read"], zones: ["local"], expiresAt: futureIso(1) });
  } catch (err) {
    messages.push((err as Error).message);
  }
  try {
    revokeToken("PTOK-does-not-exist");
  } catch (err) {
    messages.push((err as Error).message);
  }

  const mint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  authenticateToken(mint.rawToken); // ok, no error

  expect(messages.length).toBeGreaterThan(0);
  for (const message of messages) {
    expect(message).not.toContain(TOKEN_SCHEME);
    expect(message).not.toContain("aiqa_pat_");
  }
});

// SQL-injection-shaped test (test-plan gap #4): a principal name containing SQL metacharacters must
// be treated as pure data (parameterized queries), never as executable SQL, and events.detail JSON
// must round-trip intact.
test("a SQL-injection-shaped principal name is handled as data, not executed, and tasks/events survive intact", () => {
  const maliciousName = 'x"); DROP TABLE tasks;--';
  const principal = createPrincipal({ name: maliciousName, type: "human" });
  expect(principal.name).toBe(maliciousName);

  const db = getDb();
  const tasksTable = db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='tasks'").get();
  expect(tasksTable).not.toBeNull();

  const mint = mintToken({
    principalId: principal.id,
    scopes: ["task:read"],
    zones: ["local"],
    expiresAt: futureIso(1),
  });
  const eventRow = db
    .query("SELECT detail FROM events WHERE command = 'principal.token.mint' AND json_extract(detail,'$.token_id') = ?")
    .get(mint.record.id) as { detail: string } | null;
  expect(eventRow).not.toBeNull();
  const parsed = JSON.parse((eventRow as { detail: string }).detail);
  expect(parsed.principal_id).toBe(principal.id);
  expect(parsed.token_id).toBe(mint.record.id);
});
