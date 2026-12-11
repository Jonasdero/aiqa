import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getDb, __closeCachedDbForTests } from "../../src/core/db";
import { localHumanContext } from "../../src/core/context";
import { __resetPruneThrottleForTests } from "../../src/core/idempotency";
import { withIdempotency } from "../../src/server/idempotency";
import type { ApiResult } from "../../src/server/api";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-server-idempotency-"));
  process.env.AIQA_HOME = tmpHome;
  __resetPruneThrottleForTests();
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  delete process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function req(body: unknown, headers?: Record<string, string>): { req: Request; url: URL } {
  const url = new URL("http://localhost/api/v1/tasks/QA-0001/claim");
  const r = new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...(headers ?? {}) },
    body: JSON.stringify(body),
  });
  return { req: r, url };
}

function counting(result: ApiResult | ((n: number) => ApiResult)) {
  let calls = 0;
  const run = () => {
    calls++;
    return typeof result === "function" ? result(calls) : result;
  };
  return { run, count: () => calls };
}

test("replay does not re-execute run() for an identical key+body", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: { hello: "world" } });

  const { req: reqA, url } = req({}, { "Idempotency-Key": "k1" });
  const first = await withIdempotency(db, ctx, "op", "required", reqA, url, c.run);
  expect(first.status).toBe(200);
  expect(c.count()).toBe(1);

  const { req: reqB } = req({}, { "Idempotency-Key": "k1" });
  const second = await withIdempotency(db, ctx, "op", "required", reqB, url, c.run);
  expect(second.status).toBe(200);
  expect(second.json).toEqual({ hello: "world" });
  expect(c.count()).toBe(1); // NOT re-executed
});

test("Idempotency-Replayed header present on replay, absent on first execution", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: { a: 1 } });

  const { req: reqA, url } = req({}, { "Idempotency-Key": "k-header" });
  const first = await withIdempotency(db, ctx, "op", "required", reqA, url, c.run);
  expect(first.headers?.["Idempotency-Replayed"]).toBeUndefined();

  const { req: reqB } = req({}, { "Idempotency-Key": "k-header" });
  const second = await withIdempotency(db, ctx, "op", "required", reqB, url, c.run);
  expect(second.headers?.["Idempotency-Replayed"]).toBe("true");
});

test("a throwing handler leaves its uncertain outcome blocked on retry", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  let calls = 0;
  const run = () => {
    calls++;
    if (calls === 1) throw new Error("boom");
    return { status: 200, json: { ok: true } };
  };

  const { req: reqA, url } = req({}, { "Idempotency-Key": "k-throw" });
  await expect(withIdempotency(db, ctx, "op", "required", reqA, url, run)).rejects.toThrow("boom");
  expect(calls).toBe(1);

  const { req: reqB } = req({}, { "Idempotency-Key": "k-throw" });
  const retry = await withIdempotency(db, ctx, "op", "required", reqB, url, run);
  expect(retry.status).toBe(409);
  expect(calls).toBe(1);
});

test("an expired pending window does not authorize re-execution", async () => {
  process.env.AIQA_IDEMPOTENCY_PENDING_STALE_MS = "10";
  const db = getDb();
  const ctx = localHumanContext();

  // Simulate a stuck pending row directly (a handler that never returned), rather than a throw --
  // compute the SAME hash withIdempotency itself will compute for this request, so the retry is
  // recognized as a stale takeover rather than a hash-mismatch conflict.
  const { beginIdempotent } = await import("../../src/core/idempotency");
  const { computeRequestHash } = await import("../../src/server/idempotency");
  const { req: reqA, url } = req({}, { "Idempotency-Key": "k-stale" });
  const bodyText = await reqA.clone().text();
  const hash = await computeRequestHash(reqA.method, url, bodyText);
  beginIdempotent(db, ctx, "op", "k-stale", hash);

  const c = counting({ status: 200, json: { ok: true } });
  Bun.sleepSync(30);
  const outcome = await withIdempotency(db, ctx, "op", "required", reqA, url, c.run);
  expect(outcome.status).toBe(409);
  expect(c.count()).toBe(0);
  // Past the stale window the outcome stays unknown: no retry hint, a message that says to stop.
  expect(outcome.headers?.["Retry-After"]).toBeUndefined();
  expect((outcome.json as { code: string; error: string }).code).toBe("idempotency_request_in_flight");
  expect((outcome.json as { error: string }).error).toContain("will not resolve on its own");
});

test("a pending row inside the stale window sends a Retry-After for the remaining window", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const { beginIdempotent } = await import("../../src/core/idempotency");
  const { computeRequestHash } = await import("../../src/server/idempotency");
  const { req: reqA, url } = req({}, { "Idempotency-Key": "k-fresh" });
  const hash = await computeRequestHash(reqA.method, url, await reqA.clone().text());
  beginIdempotent(db, ctx, "op", "k-fresh", hash);
  const outcome = await withIdempotency(db, ctx, "op", "required", reqA, url, () => ({ status: 200, json: {} }));
  expect(outcome.status).toBe(409);
  expect(Number(outcome.headers?.["Retry-After"])).toBeGreaterThan(1);
});

test("an error response is replayed because its handler may already have committed", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  let calls = 0;
  const run = () => {
    calls++;
    return { status: 409, json: { error: "lease_held" } };
  };

  const { req: reqA, url } = req({}, { "Idempotency-Key": "k-409" });
  const first = await withIdempotency(db, ctx, "op", "required", reqA, url, run);
  expect(first.status).toBe(409);
  expect(calls).toBe(1);

  const { req: reqB } = req({}, { "Idempotency-Key": "k-409" });
  const second = await withIdempotency(db, ctx, "op", "required", reqB, url, run);
  expect(second.status).toBe(409);
  expect(calls).toBe(1);
});

test("malformed key -> 400 before run() is ever called", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: {} });
  const { req: r, url } = req({}, { "Idempotency-Key": "bad key with spaces" });
  const result = await withIdempotency(db, ctx, "op", "required", r, url, c.run);
  expect(result.status).toBe(400);
  expect((result.json as { code: string }).code).toBe("invalid_idempotency_key");
  expect(c.count()).toBe(0);
});

test("missing key on required -> 400 before run() is ever called", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: {} });
  const { req: r, url } = req({});
  const result = await withIdempotency(db, ctx, "op", "required", r, url, c.run);
  expect(result.status).toBe(400);
  expect((result.json as { code: string }).code).toBe("idempotency_key_required");
  expect(c.count()).toBe(0);
});

test("missing key on optional -> run() executes, zero rows written to idempotency_records", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: {} });
  const { req: r, url } = req({});
  const result = await withIdempotency(db, ctx, "op", "optional", r, url, c.run);
  expect(result.status).toBe(200);
  expect(c.count()).toBe(1);
  const rows = db.query("SELECT COUNT(*) AS n FROM idempotency_records").get() as { n: number };
  expect(rows.n).toBe(0);
});

test("key present on off mode -> silently ignored, run() executes normally", async () => {
  const db = getDb();
  const ctx = localHumanContext();
  const c = counting({ status: 200, json: {} });
  const { req: r, url } = req({}, { "Idempotency-Key": "k-off" });
  const result = await withIdempotency(db, ctx, "op", "off", r, url, c.run);
  expect(result.status).toBe(200);
  expect(c.count()).toBe(1);
  const rows = db.query("SELECT COUNT(*) AS n FROM idempotency_records").get() as { n: number };
  expect(rows.n).toBe(0);
});
