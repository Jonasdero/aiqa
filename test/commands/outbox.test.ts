import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runOutboxList, runOutboxPrune, runOutboxPublish, runOutboxRetry } from "../../src/commands/outbox";
import { AuthorizationError, SCOPES, type RequestContext } from "../../src/core/context";
import { __closeCachedDbForTests } from "../../src/core/db";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-outbox-command-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function context(scopes: RequestContext["scopes"]): RequestContext {
  return { requestId: "test", principalId: null, actor: "test", principalType: "human", scopes, zones: ["*"] };
}

test("outbox commands use existing task:read and admin:policies scopes", async () => {
  expect(() => runOutboxList({}, context(SCOPES.filter((scope) => scope !== "task:read")))).toThrow(AuthorizationError);
  expect(() => runOutboxPublish({}, context(["task:read"]))).toThrow(AuthorizationError);
  expect(() => runOutboxRetry("missing", context(["task:read"]))).toThrow(AuthorizationError);
  expect(() => runOutboxPrune({}, context(["task:read"]))).toThrow(AuthorizationError);
  expect(runOutboxList({}, context(["task:read"]))).toEqual([]);
  expect((await runOutboxPublish({}, context(["admin:policies"]))).claimed).toBe(0);
  expect(runOutboxPrune({}, context(["admin:policies"]))).toBe(0);
});

test("outbox command is registered in CLI help", async () => {
  const proc = Bun.spawn(["bun", path.resolve(import.meta.dir, "../../src/cli.ts"), "--help"], {
    stdout: "pipe", stderr: "pipe", env: { ...process.env, AIQA_HOME: tmpHome } as Record<string, string>,
  });
  expect(await proc.exited).toBe(0);
  const help = await new Response(proc.stdout).text();
  expect(help).toContain("aiqa outbox");
  expect(help).toContain("prune");
});
