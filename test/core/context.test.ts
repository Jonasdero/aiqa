import { test, expect, afterEach } from "bun:test";
import {
  AuthorizationError,
  DEFAULT_ZONE,
  hasScope,
  isValidZone,
  localHumanContext,
  requireScope,
  requireZone,
  serviceModeEnabled,
  SCOPES,
  ZONE_WILDCARD,
  zoneAllowed,
  ZONES,
  parseZones,
  type RequestContext,
} from "../../src/core/context";

afterEach(() => {
  delete process.env.AIQA_SERVICE_MODE;
  delete process.env.AIQA_ACTOR;
  delete process.env.AIQA_SESSION_ID;
});

function ctxWith(overrides: Partial<RequestContext>): RequestContext {
  return {
    requestId: "req-1",
    principalId: null,
    actor: null,
    principalType: "human",
    scopes: [],
    zones: [],
    ...overrides,
  };
}

test("hasScope returns true when the scope is present", () => {
  expect(hasScope(ctxWith({ scopes: ["task:read"] }), "task:read")).toBe(true);
});

test("hasScope returns false when the scope is absent", () => {
  expect(hasScope(ctxWith({ scopes: ["task:read"] }), "task:update")).toBe(false);
});

test("requireScope passes silently when the scope is present", () => {
  expect(() => requireScope(ctxWith({ scopes: ["lease:claim"] }), "lease:claim")).not.toThrow();
});

test("requireScope throws AuthorizationError with code missing_scope when absent", () => {
  const ctx = ctxWith({ scopes: [] });
  try {
    requireScope(ctx, "lease:claim");
    throw new Error("expected requireScope to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(AuthorizationError);
    expect((err as AuthorizationError).code).toBe("missing_scope");
    expect((err as Error).message).toContain("lease:claim");
    expect((err as Error).message).not.toContain("aiqa_pat_");
    expect((err as Error).message).not.toContain("PRIN-");
  }
});

test("zoneAllowed matches an exact zone", () => {
  expect(zoneAllowed(ctxWith({ zones: ["local"] }), "local")).toBe(true);
});

test("zoneAllowed matches the wildcard", () => {
  expect(zoneAllowed(ctxWith({ zones: [ZONE_WILDCARD] }), "anything")).toBe(true);
});

test("zoneAllowed rejects an unlisted zone", () => {
  expect(zoneAllowed(ctxWith({ zones: ["remote"] }), "local")).toBe(false);
});

test("zoneAllowed denies everything when zones is empty (fail-closed)", () => {
  expect(zoneAllowed(ctxWith({ zones: [] }), "local")).toBe(false);
  expect(zoneAllowed(ctxWith({ zones: [] }), ZONE_WILDCARD)).toBe(false);
});

test("requireZone throws AuthorizationError with code forbidden_zone on an unlisted zone", () => {
  const ctx = ctxWith({ zones: ["remote"] });
  try {
    requireZone(ctx, "local");
    throw new Error("expected requireZone to throw");
  } catch (err) {
    expect(err).toBeInstanceOf(AuthorizationError);
    expect((err as AuthorizationError).code).toBe("forbidden_zone");
    expect((err as Error).message).toContain("local");
  }
});

test("localHumanContext defaults to every SCOPES entry and the zone wildcard", () => {
  const ctx = localHumanContext();
  expect([...ctx.scopes]).toEqual([...SCOPES]);
  expect([...ctx.zones]).toEqual([ZONE_WILDCARD]);
  expect(ctx.principalId).toBeNull();
  expect(ctx.principalType).toBe("human");
});

test("localHumanContext produces a unique requestId per call", () => {
  const a = localHumanContext();
  const b = localHumanContext();
  expect(a.requestId).not.toBe(b.requestId);
});

test("localHumanContext resolves actor from AIQA_ACTOR", () => {
  process.env.AIQA_ACTOR = "actor-from-env";
  expect(localHumanContext().actor).toBe("actor-from-env");
});

test("localHumanContext falls back to AIQA_SESSION_ID when AIQA_ACTOR is unset", () => {
  process.env.AIQA_SESSION_ID = "session-from-env";
  expect(localHumanContext().actor).toBe("session-from-env");
});

test("localHumanContext actor is null when neither env var is set", () => {
  expect(localHumanContext().actor).toBeNull();
});

test("localHumanContext throws when serviceModeEnabled() is true", () => {
  process.env.AIQA_SERVICE_MODE = "1";
  expect(() => localHumanContext()).toThrow(/service mode/i);
});

test("serviceModeEnabled returns true for explicit on-values and unrecognized garbage", () => {
  for (const value of ["1", "true", "yes", "on", "TRUE", "garbage-value"]) {
    process.env.AIQA_SERVICE_MODE = value;
    expect(serviceModeEnabled()).toBe(true);
  }
});

test("serviceModeEnabled returns false for unset and explicit off-values (case-insensitive)", () => {
  delete process.env.AIQA_SERVICE_MODE;
  expect(serviceModeEnabled()).toBe(false);

  for (const value of ["", "0", "false", "no", "off", "FALSE", "Off"]) {
    process.env.AIQA_SERVICE_MODE = value;
    expect(serviceModeEnabled()).toBe(false);
  }
});

test("DEFAULT_ZONE is 'local'", () => {
  expect(DEFAULT_ZONE).toBe("local");
});

// Phase 10 (commit 4): the slug pattern every ZONES entry must satisfy. Tested over ZONES ITSELF
// (not a hand-picked sample) so a malformed default fails loudly here instead of silently shipping.
const ZONE_SLUG_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

test("every ZONES entry matches the slug pattern (including the hyphenated 'team-a')", () => {
  expect(ZONES).toContain("team-a");
  for (const zone of ZONES) {
    expect(zone).toMatch(ZONE_SLUG_PATTERN);
  }
});

test("parseZones uses the example zones when AIQA_ZONES is unset or blank", () => {
  expect(parseZones(undefined)).toEqual(["local", "personal", "finance", "ops", "team-a", "team-b", "recovered"]);
  expect(parseZones("  ")).toEqual(parseZones(undefined));
});

test("parseZones replaces the examples with the operator list and always keeps local and recovered", () => {
  expect(parseZones(" acme , team-x,acme ")).toEqual(["local", "acme", "team-x", "recovered"]);
});

test("parseZones rejects a non-slug entry, including the wildcard", () => {
  expect(() => parseZones("ok,Bad Zone")).toThrow('AIQA_ZONES: invalid zone "Bad Zone"');
  expect(() => parseZones("*")).toThrow("AIQA_ZONES");
});

test("isValidZone accepts every ZONES member", () => {
  for (const zone of ZONES) {
    expect(isValidZone(zone)).toBe(true);
  }
});

test("isValidZone rejects the ZONE_WILDCARD -- it's a token grant, never a task placement zone", () => {
  expect(isValidZone(ZONE_WILDCARD)).toBe(false);
});

test("isValidZone rejects an empty string and an unknown zone", () => {
  expect(isValidZone("")).toBe(false);
  expect(isValidZone("Nope")).toBe(false);
});

test("DEFAULT_ZONE is itself a valid zone", () => {
  expect(isValidZone(DEFAULT_ZONE)).toBe(true);
});
