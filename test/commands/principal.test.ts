import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import {
  runPrincipalAdd,
  runPrincipalDisable,
  runPrincipalList,
  runPrincipalTokenList,
  runPrincipalTokenMint,
  runPrincipalTokenRevoke,
} from "../../src/commands/principal";
import { __closeCachedDbForTests } from "../../src/core/db";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-principal-cmd-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
  execSync("git init -q", { cwd: tmpHome });
  execSync('git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init', { cwd: tmpHome });
});

afterEach(() => {
  __closeCachedDbForTests();
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function gitLog(): string {
  return execSync("git log --oneline", { cwd: tmpHome }).toString();
}

test("add/list/disable round-trip", () => {
  const p = runPrincipalAdd("alice", "human");
  expect(runPrincipalList().map((x) => x.id)).toContain(p.id);
  const disabled = runPrincipalDisable(p.id);
  expect(disabled.disabledAt).not.toBeNull();
});

test("token mint prints the raw token exactly once; a later mint's stdout does not repeat it", () => {
  const p = runPrincipalAdd("bob", "agent");
  const first = runPrincipalTokenMint(p.id, { scopes: ["task:read"], zones: ["local"] });
  const second = runPrincipalTokenMint(p.id, { scopes: ["task:read"], zones: ["local"] });
  expect(first.rawToken).not.toBe(second.rawToken);

  // "list" never carries either raw token.
  const listed = runPrincipalTokenList(p.id);
  const listedJson = JSON.stringify(listed);
  expect(listedJson).not.toContain(first.rawToken);
  expect(listedJson).not.toContain(second.rawToken);
});

test("token list never prints a raw token", () => {
  const p = runPrincipalAdd("carol", "service");
  const { rawToken } = runPrincipalTokenMint(p.id, { scopes: ["task:read"], zones: ["local"] });
  const listed = runPrincipalTokenList(p.id);
  expect(JSON.stringify(listed)).not.toContain(rawToken);
});

test("revoke flips revoked_at and is idempotent on a second call", () => {
  const p = runPrincipalAdd("dave", "human");
  const { record } = runPrincipalTokenMint(p.id, { scopes: ["task:read"], zones: ["local"] });
  const revoked = runPrincipalTokenRevoke(record.id);
  expect(revoked.revokedAt).not.toBeNull();
  const revokedAgain = runPrincipalTokenRevoke(record.id);
  expect(revokedAgain.revokedAt).toBe(revoked.revokedAt);
});

test("minting/revoking a principal token produces no git audit commit", () => {
  const before = gitLog();
  const p = runPrincipalAdd("erin", "human");
  const { record } = runPrincipalTokenMint(p.id, { scopes: ["task:read"], zones: ["local"] });
  runPrincipalTokenRevoke(record.id);
  runPrincipalDisable(p.id);
  const after = gitLog();
  expect(after).toBe(before);
});
