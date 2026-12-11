import { afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runNew } from "../../src/commands/new";
import { runTaskLinkAdd, runTaskLinkList, runTaskLinkRemove } from "../../src/commands/task-link";
import { AuthorizationError, SCOPES, type RequestContext } from "../../src/core/context";
import { __closeCachedDbForTests } from "../../src/core/db";

const CLI = path.resolve(import.meta.dir, "../../src/cli.ts");
let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-task-link-command-"));
  process.env.AIQA_HOME = tmpHome;
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function newTask(): string {
  return runNew("bug", { project: "p", title: "Linked", description: "External task link." });
}

function context(scopes: RequestContext["scopes"], zones: readonly string[] = ["*"]): RequestContext {
  return {
    requestId: crypto.randomUUID(),
    principalId: null,
    actor: "test-operator",
    principalType: "human",
    scopes,
    zones,
  };
}

async function cli(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AIQA_HOME: tmpHome } as Record<string, string>,
  });
  const code = await proc.exited;
  return {
    code,
    stdout: await new Response(proc.stdout).text(),
    stderr: await new Response(proc.stderr).text(),
  };
}

test("task link add/remove require task:update and list requires task:read", () => {
  const taskId = newTask();
  const withoutUpdate = context(SCOPES.filter((scope) => scope !== "task:update"));
  expect(() => runTaskLinkAdd(taskId, { system: "github", relation: "issue", externalId: "1" }, withoutUpdate)).toThrow(
    AuthorizationError
  );

  const updateOnly = context(["task:update"]);
  const added = runTaskLinkAdd(taskId, { system: "github", relation: "issue", externalId: "1" }, updateOnly);
  expect(() =>
    runTaskLinkRemove(taskId, { system: "github", relation: "issue", externalId: "1" }, withoutUpdate)
  ).toThrow(AuthorizationError);
  expect(() => runTaskLinkList(taskId, updateOnly)).toThrow(AuthorizationError);
  expect(runTaskLinkList(taskId, context(["task:read"]))).toEqual([added]);
  expect(runTaskLinkRemove(taskId, { system: "github", relation: "issue", externalId: "1" }, updateOnly)).toEqual(added);
});

test("task link commands reject a principal outside the task zone", () => {
  const taskId = newTask();
  const wrongZone = context(["task:update"], ["ops"]);
  expect(() => runTaskLinkAdd(taskId, { system: "linear", relation: "issue", externalId: "LIN-1" }, wrongZone)).toThrow(
    AuthorizationError
  );
  try {
    runTaskLinkAdd(taskId, { system: "linear", relation: "issue", externalId: "LIN-1" }, wrongZone);
  } catch (error) {
    expect((error as AuthorizationError).code).toBe("forbidden_zone");
  }
});

test("aiqa link add/list/rm is registered and round trips through COMMAND_TABLE", async () => {
  const taskId = newTask();
  const add = await cli([
    "link",
    "add",
    taskId,
    "--system",
    "github",
    "--relation",
    "issue",
    "--external-id",
    "77",
    "--metadata",
    '{"label":"cli"}',
  ]);
  expect(add.code).toBe(0);

  const list = await cli(["link", "list", taskId, "--json"]);
  expect(list.code).toBe(0);
  expect(JSON.parse(list.stdout)).toEqual([
    expect.objectContaining({ taskId, system: "github", relation: "issue", externalId: "77", metadata: '{"label":"cli"}' }),
  ]);

  const remove = await cli([
    "link",
    "rm",
    taskId,
    "--system",
    "github",
    "--relation",
    "issue",
    "--external-id",
    "77",
  ]);
  expect(remove.code).toBe(0);
  expect(JSON.parse((await cli(["link", "list", taskId, "--json"])).stdout)).toEqual([]);
});

test("aiqa link add rejects bare url and metadata flags instead of silently dropping them", async () => {
  const taskId = newTask();
  expect((await cli(["link", "add", taskId, "--system", "github", "--relation", "issue", "--external-id", "1", "--url"])).stderr)
    .toContain("--url requires a value");
  expect((await cli(["link", "add", taskId, "--system", "github", "--relation", "issue", "--external-id", "1", "--metadata"])).stderr)
    .toContain("--metadata requires a JSON value");
});
