import crypto from "node:crypto";

// SHA-256 hex digest of `value`. Used to hash principal-token secrets before they're persisted
// (src/core/principals.ts never stores a raw token) and, as a length-independent transform, to
// keep constantTimeEqual's timingSafeEqual call constant-time regardless of input length (see
// below).
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

// Constant-time string comparison, used so a mistyped/guessed token can't be brute-forced by timing
// how quickly it's rejected. `timingSafeEqual` throws on unequal-length buffers, and returning early
// on a length mismatch would itself leak timing (short guesses reject faster than long ones), so
// instead we always compare a fixed-length digest-style pair: hash both inputs to a constant-size
// buffer first via a length-independent transform (padding the shorter side is not viable — it would
// still branch on the *original* length before padding). Comparing SHA-256 digests keeps the
// timingSafeEqual call itself constant-time regardless of the raw input lengths.
export function constantTimeEqual(a: string, b: string): boolean {
  const digestA = crypto.createHash("sha256").update(a, "utf8").digest();
  const digestB = crypto.createHash("sha256").update(b, "utf8").digest();
  return crypto.timingSafeEqual(digestA, digestB);
}
