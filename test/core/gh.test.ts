import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createGhClient, GhError, makeGhRunner, type GhRunner } from "../../src/core/gh";

function scripted(results: Array<{ code: number; stdout?: string; stderr?: string }>) {
  const calls: string[][] = [];
  const runner: GhRunner = (args) => {
    calls.push(args);
    const r = results[Math.min(calls.length - 1, results.length - 1)];
    return { code: r.code, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  return { runner, calls };
}

test("a rate limit is retried 3 times with 2s/8s/30s backoff, then throws a rateLimited GhError", () => {
  const { runner, calls } = scripted([{ code: 1, stderr: "gh: API rate limit exceeded (HTTP 403)" }]);
  const sleeps: number[] = [];
  const gh = createGhClient(runner, { sleep: (ms) => sleeps.push(ms) });
  let err: unknown;
  try { gh.run(["api", "repos/o/r/issues"]); } catch (e) { err = e; }
  expect(err).toBeInstanceOf(GhError);
  expect((err as GhError).rateLimited).toBe(true);
  expect(calls.length).toBe(4);
  expect(sleeps).toEqual([2000, 8000, 30000]);
});

test("a rate limit that clears mid-way succeeds without further retries", () => {
  const { runner, calls } = scripted([{ code: 1, stderr: "HTTP 429" }, { code: 0, stdout: "ok" }]);
  const gh = createGhClient(runner, { sleep: () => {} });
  expect(gh.run(["api", "x"])).toBe("ok");
  expect(calls.length).toBe(2);
});

test("404 and 403-permission errors are not retried and carry the HTTP status", () => {
  for (const [stderr, status] of [["gh: Not Found (HTTP 404)", 404], ["gh: Resource not accessible by integration (HTTP 403)", 403]] as const) {
    const { runner, calls } = scripted([{ code: 1, stderr }]);
    const sleeps: number[] = [];
    const gh = createGhClient(runner, { sleep: (ms) => sleeps.push(ms) });
    let err: unknown;
    try { gh.run(["api", "x"]); } catch (e) { err = e; }
    expect((err as GhError).status).toBe(status);
    expect((err as GhError).rateLimited).toBe(false);
    expect(calls.length).toBe(1);
    expect(sleeps).toEqual([]);
  }
});

test("GhError message redacts a ghp_ token and the home path from stderr", () => {
  const token = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
  const { runner } = scripted([{ code: 1, stderr: `bad credentials ${token} in /Users/jane/.config/gh/hosts.yml (HTTP 401)` }]);
  const gh = createGhClient(runner, { sleep: () => {} });
  let err: unknown;
  try { gh.run(["api", "x"]); } catch (e) { err = e; }
  const msg = (err as GhError).message;
  expect(msg).not.toContain(token);
  expect(msg).not.toContain("jane");
});

test("a missing gh binary gives an install hint", () => {
  const runner = makeGhRunner("aiqa-no-such-binary-xyz");
  expect(() => runner(["--version"])).toThrow(/gh CLI not found.*gh auth login/);
});

test("lines() parses one JSON value per line and throws GhError on a non-JSON line", () => {
  const ok = createGhClient(scripted([{ code: 0, stdout: '{"a":1}\n\n{"a":2}\n' }]).runner, { sleep: () => {} });
  expect(ok.lines<{ a: number }>(["api", "x"])).toEqual([{ a: 1 }, { a: 2 }]);
  const bad = createGhClient(scripted([{ code: 0, stdout: '{"a":1}\nnot json\n' }]).runner, { sleep: () => {} });
  expect(() => bad.lines(["api", "x"])).toThrow(GhError);
});

test("mutating calls pace themselves with a 1s sleep; reads do not", () => {
  const sleeps: number[] = [];
  const gh = createGhClient(scripted([{ code: 0, stdout: "{}" }]).runner, { sleep: (ms) => sleeps.push(ms) });
  gh.run(["api", "repos/o/r/issues/1"]);
  expect(sleeps).toEqual([]);
  gh.run(["api", "repos/o/r/issues", "-X", "POST", "--input", "-"], "{}");
  gh.run(["api", "-X", "DELETE", "repos/o/r/issues/1/labels/x"]);
  expect(sleeps).toEqual([1000, 1000]);
});

test("a 5xx on a mutating call is not retried (the write may have landed) and aborts the run; a 5xx on a read is retried", () => {
  const post = scripted([{ code: 1, stderr: "Bad Gateway (HTTP 502)" }]);
  const sleeps: number[] = [];
  const gh = createGhClient(post.runner, { sleep: (ms) => sleeps.push(ms) });
  let err: unknown;
  try { gh.run(["api", "repos/o/r/issues", "-X", "POST", "--input", "-"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(true);
  expect(post.calls.length).toBe(1);
  expect(sleeps).toEqual([]);
  const get = scripted([{ code: 1, stderr: "HTTP 503" }, { code: 0, stdout: "ok" }]);
  expect(createGhClient(get.runner, { sleep: () => {} }).run(["api", "repos/o/r/issues/1"])).toBe("ok");
  expect(get.calls.length).toBe(2);
});

test("#11 any non-4xx failure of a write (504, network) aborts without a retry; a 422 is an ordinary error", () => {
  for (const stderr of ["Gateway Timeout (HTTP 504)", "dial tcp: connection reset by peer", "context deadline exceeded"]) {
    const { runner, calls } = scripted([{ code: 1, stderr }]);
    const gh = createGhClient(runner, { sleep: () => {} });
    let err: unknown;
    try { gh.run(["api", "repos/o/r/issues", "-X", "POST", "--input", "-"], "{}"); } catch (e) { err = e; }
    expect((err as GhError).rateLimited).toBe(true);
    expect(calls.length).toBe(1);
  }
  const { runner } = scripted([{ code: 1, stderr: "Validation Failed (HTTP 422)" }]);
  let err: unknown;
  try { createGhClient(runner, { sleep: () => {} }).run(["api", "x", "-X", "PATCH"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(false);
});

test("#11b a 5xx with rate-limit text on a write is not retried; a thrown runner error aborts a write but is retried on a read", () => {
  const a = scripted([{ code: 1, stderr: "API rate limit exceeded (HTTP 503)" }]);
  const sleeps: number[] = [];
  let err: unknown;
  try { createGhClient(a.runner, { sleep: (ms) => sleeps.push(ms) }).run(["api", "repos/o/r/issues", "-X", "POST"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(true);
  expect(a.calls.length).toBe(1);
  expect(sleeps).toEqual([]);
  const boom: GhRunner = () => { throw new Error("spawn exploded"); };
  err = undefined;
  try { createGhClient(boom, { sleep: () => {} }).run(["api", "x", "-X", "PATCH"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(true);
  let calls = 0;
  const flaky: GhRunner = () => { if (calls++ === 0) throw new Error("spawn exploded"); return { code: 0, stdout: "fine", stderr: "" }; };
  expect(createGhClient(flaky, { sleep: () => {} }).run(["api", "repos/o/r/issues/1"])).toBe("fine");
});

test("a write inside a lock is neither retried nor paced; settle() pays the pacing afterwards", () => {
  const { runner, calls } = scripted([{ code: 1, stderr: "API rate limit exceeded (HTTP 403)" }, { code: 0 }]);
  const sleeps: number[] = [];
  const gh = createGhClient(runner, { sleep: (ms) => sleeps.push(ms) });
  expect(() => gh.run(["api", "x", "-X", "POST"], "{}", true)).toThrow(GhError);
  expect(calls.length).toBe(1);
  gh.run(["api", "x", "-X", "POST"], "{}", true);
  expect(sleeps).toEqual([]);
  gh.settle();
  expect(sleeps).toEqual([1000]);
});

test("a write that outlives its timeout is an indeterminate write and aborts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-fakegh-"));
  const bin = path.join(dir, "gh");
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 2\n", { mode: 0o755 });
  try {
    const gh = createGhClient(makeGhRunner(bin, 100), { sleep: () => {} });
    let err: unknown;
    try { gh.run(["api", "x", "-X", "POST"], "{}"); } catch (e) { err = e; }
    expect((err as GhError).rateLimited).toBe(true);
    expect((err as GhError).message).toMatch(/timed out/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#11c a GhError thrown by the runner on a write aborts (indeterminate); on a read it is retried", () => {
  const writer: GhRunner = () => { throw new GhError("write failed"); };
  let err: unknown;
  let calls = 0;
  const counting: GhRunner = (a, i) => { calls++; return writer(a, i); };
  try { createGhClient(counting, { sleep: () => {} }).run(["api", "x", "-X", "POST"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(true);
  expect(calls).toBe(1);
  let n = 0;
  const flaky: GhRunner = () => { if (n++ === 0) throw new GhError("read failed"); return { code: 0, stdout: "fine", stderr: "" }; };
  expect(createGhClient(flaky, { sleep: () => {} }).run(["api", "repos/o/r/issues/1"])).toBe("fine");
});

test("a read that outlives its timeout fails after retries without aborting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-fakegh-"));
  const bin = path.join(dir, "gh");
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 1\n", { mode: 0o755 });
  try {
    const gh = createGhClient(makeGhRunner(bin, 8000, 50), { sleep: () => {} });
    let err: unknown;
    try { gh.run(["api", "repos/o/r/issues/1"]); } catch (e) { err = e; }
    expect((err as GhError).message).toMatch(/timed out/);
    expect((err as GhError).rateLimited).toBe(false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("#11d a 'gh CLI not found' GhError from a runner after preflight is an indeterminate write; a really missing binary is a plain failure", () => {
  const late: GhRunner = () => { throw new GhError("gh CLI not found; install it and run gh auth login"); };
  let err: unknown;
  try { createGhClient(late, { sleep: () => {} }).run(["api", "x", "-X", "POST"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).rateLimited).toBe(true);
  err = undefined;
  try { createGhClient(makeGhRunner("aiqa-no-such-binary-xyz"), { sleep: () => {} }).run(["api", "x", "-X", "POST"], "{}"); } catch (e) { err = e; }
  expect((err as GhError).message).toMatch(/not found/);
  expect((err as GhError).rateLimited).toBe(false);
});
