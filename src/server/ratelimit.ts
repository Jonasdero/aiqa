// Standard token-bucket rate limiter, in-memory, per server instance.

export interface Bucket {
  capacity: number;
  refillPerSec: number;
}

export const AUTH_BUCKET: Bucket = { capacity: 5, refillPerSec: 1 / 30 };
export const MUTATE_BUCKET: Bucket = { capacity: 60, refillPerSec: 1 };

interface BucketState {
  tokens: number;
  last: number;
}

const MAX_MAP_SIZE = 10000;

export interface Limiter {
  take(key: string, b: Bucket, now?: number): { allowed: boolean; retryAfterSec: number };
  // Exposed for tests only, mirroring the __internal escape-hatch pattern already used in
  // src/core/principals.ts.
  __internal: { size(): number };
}

export function createLimiter(): Limiter {
  const map = new Map<string, BucketState>();

  // The same raw key (e.g. a client IP) can legitimately be rate-limited against two different
  // buckets (AUTH_BUCKET vs MUTATE_BUCKET) at different call sites -- keying the internal map by
  // `key` alone would let one bucket's consumption bleed into the other's count. Including the
  // bucket's shape in the internal key keeps them independent without requiring callers to do
  // anything special.
  function mapKey(key: string, b: Bucket): string {
    return `${key}:${b.capacity}:${b.refillPerSec}`;
  }

  function take(key: string, b: Bucket, now: number = Date.now()): { allowed: boolean; retryAfterSec: number } {
    const internalKey = mapKey(key, b);
    const existing = map.get(internalKey);
    let state: BucketState;
    // FIX S4: when a bucket has fully recovered, this call is served from a fresh full bucket but
    // the resulting state is NOT persisted -- the key is left genuinely absent from the map,
    // matching a brand-new key. Persisting it here would silently undo the eviction below.
    let evicted = false;
    if (existing) {
      const elapsedSec = Math.max(0, (now - existing.last) / 1000);
      const refilled = Math.min(b.capacity, existing.tokens + elapsedSec * b.refillPerSec);
      if (refilled >= b.capacity) {
        map.delete(internalKey);
        state = { tokens: b.capacity, last: now };
        evicted = true;
      } else {
        state = { tokens: refilled, last: now };
      }
    } else {
      state = { tokens: b.capacity, last: now };
    }

    let allowed: boolean;
    let retryAfterSec: number;
    if (state.tokens >= 1) {
      state.tokens -= 1;
      allowed = true;
      retryAfterSec = 0;
    } else {
      allowed = false;
      retryAfterSec = Math.ceil((1 - state.tokens) / b.refillPerSec);
    }
    if (!evicted) map.set(internalKey, state);

    // Hard cap: bound memory even under a flood of distinct keys, evicting the oldest-touched
    // entries first once the map grows past the cap. Not a fancy LRU -- a bounded scan is fine at
    // this scale.
    if (map.size > MAX_MAP_SIZE) {
      const entries = [...map.entries()].sort((a, z) => a[1].last - z[1].last);
      const excess = map.size - MAX_MAP_SIZE;
      for (let i = 0; i < excess; i++) map.delete(entries[i][0]);
    }

    return { allowed, retryAfterSec };
  }

  return { take, __internal: { size: () => map.size } };
}
