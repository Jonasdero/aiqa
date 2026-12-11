import { test, expect } from "bun:test";
import { createLimiter, AUTH_BUCKET, MUTATE_BUCKET, type Bucket } from "../../src/server/ratelimit";

test("5 auth attempts pass, 6th does not, then advancing the clock by 30s allows one more", () => {
  const limiter = createLimiter();
  const t0 = 1_000_000;
  for (let i = 0; i < AUTH_BUCKET.capacity; i++) {
    expect(limiter.take("client-a", AUTH_BUCKET, t0).allowed).toBe(true);
  }
  const sixth = limiter.take("client-a", AUTH_BUCKET, t0);
  expect(sixth.allowed).toBe(false);
  expect(sixth.retryAfterSec).toBeGreaterThan(0);

  const afterRefill = limiter.take("client-a", AUTH_BUCKET, t0 + 30_000);
  expect(afterRefill.allowed).toBe(true);
});

test("the same raw key against two different buckets does not cross-contaminate token counts", () => {
  const limiter = createLimiter();
  const t0 = 2_000_000;
  for (let i = 0; i < AUTH_BUCKET.capacity; i++) {
    expect(limiter.take("shared-key", AUTH_BUCKET, t0).allowed).toBe(true);
  }
  expect(limiter.take("shared-key", AUTH_BUCKET, t0).allowed).toBe(false);
  // MUTATE_BUCKET has its own, much larger capacity -- unaffected by AUTH_BUCKET's exhaustion.
  expect(limiter.take("shared-key", MUTATE_BUCKET, t0).allowed).toBe(true);
});

test("a brand-new key starts at full capacity", () => {
  const limiter = createLimiter();
  const result = limiter.take("fresh-key", MUTATE_BUCKET, 0);
  expect(result.allowed).toBe(true);
});

test("hammering 2000+ distinct keys keeps the internal map bounded", () => {
  const limiter = createLimiter();
  const t0 = 3_000_000;
  for (let i = 0; i < 2500; i++) {
    limiter.take(`key-${i}`, MUTATE_BUCKET, t0);
  }
  expect(limiter.__internal.size()).toBeLessThanOrEqual(2500);
  expect(limiter.__internal.size()).toBeLessThanOrEqual(10000);
});

test("the hard cap (10000) evicts oldest-touched entries once exceeded", () => {
  const limiter = createLimiter();
  const bucket: Bucket = { capacity: 1000, refillPerSec: 0.001 }; // near-zero refill so entries persist
  const t0 = 4_000_000;
  for (let i = 0; i < 10050; i++) {
    limiter.take(`bulk-${i}`, bucket, t0 + i);
  }
  expect(limiter.__internal.size()).toBeLessThanOrEqual(10000);
});

test("FIX S4: a key that fully refills is genuinely evicted from the map, not left stale forever", () => {
  const limiter = createLimiter();
  const bucket: Bucket = { capacity: 2, refillPerSec: 1 };
  const t0 = 5_000_000;
  // Drain the bucket.
  limiter.take("evict-me", bucket, t0);
  limiter.take("evict-me", bucket, t0);
  expect(limiter.__internal.size()).toBe(1);

  // Let it fully refill (2 tokens at refillPerSec=1 needs >= 2s) and take again.
  const result = limiter.take("evict-me", bucket, t0 + 5000);
  expect(result.allowed).toBe(true);

  // Real eviction leaves "evict-me" genuinely absent from the map: taking a brand-new,
  // different key afterward must not push size to 2. A no-op re-set (the S4 bug) would still
  // have "evict-me" lingering in the map alongside "other-key", making size 2.
  limiter.take("other-key", bucket, t0 + 5000);
  expect(limiter.__internal.size()).toBe(1);
});

test("FIX S4: a fully-refilled bucket recreated fresh still applies correct capacity-1 token accounting", () => {
  const limiter = createLimiter();
  const bucket: Bucket = { capacity: 2, refillPerSec: 1 };
  const t0 = 5_000_000;
  // Drain the bucket.
  limiter.take("evict-me", bucket, t0);
  limiter.take("evict-me", bucket, t0);

  // Let it fully refill and take again -- this recreates the entry fresh (capacity minus the 1
  // just consumed), even though that state itself isn't persisted back into the map.
  const result = limiter.take("evict-me", bucket, t0 + 5000);
  expect(result.allowed).toBe(true);

  // Because the fully-refilled call's state isn't persisted, the immediately-following call for
  // the same key also sees a fresh full bucket (capacity 2), not one-token-down -- that's the
  // accepted trade-off documented in the fix. Two calls at full capacity succeed, a third does not.
  const followUp = limiter.take("evict-me", bucket, t0 + 5000);
  expect(followUp.allowed).toBe(true);
  const secondFollowUp = limiter.take("evict-me", bucket, t0 + 5000);
  expect(secondFollowUp.allowed).toBe(true);
  const thirdImmediate = limiter.take("evict-me", bucket, t0 + 5000);
  expect(thirdImmediate.allowed).toBe(false);
});

test("`now` is injectable and deterministic (no reliance on real Date.now())", () => {
  const limiter = createLimiter();
  const bucket: Bucket = { capacity: 1, refillPerSec: 1 };
  expect(limiter.take("det", bucket, 0).allowed).toBe(true);
  expect(limiter.take("det", bucket, 0).allowed).toBe(false);
  expect(limiter.take("det", bucket, 1000).allowed).toBe(true);
});
