import { test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { EventEmitter } from "node:events";
import { runNew } from "../../src/commands/new";
import { runReorderInteractive } from "../../src/commands/reorder";
import { mutationLockPath } from "../../src/core/paths";
import { queryTasks } from "../../src/core/store";

let tmpHome: string;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "aiqa-reorder-tty-"));
  process.env.AIQA_HOME = tmpHome;
  fs.mkdirSync(path.join(tmpHome, "tasks"), { recursive: true });
});

afterEach(() => {
  delete process.env.AIQA_HOME;
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

function fakeNonTtyInput() {
  const stream = new EventEmitter() as any;
  stream.isTTY = false;
  stream.resume = () => stream;
  stream.pause = () => stream;
  return stream;
}

function fakeOutput() {
  const stream = new EventEmitter() as any;
  stream.write = () => true;
  return stream;
}

test("runReorderInteractive rejects on non-TTY input instead of silently succeeding", async () => {
  runNew("bug", { project: "photon", title: "A", description: "A description." });
  await expect(
    runReorderInteractive({}, fakeNonTtyInput(), fakeOutput())
  ).rejects.toThrow("--apply");
});

function fakeTtyInput() {
  const stream = new EventEmitter() as any;
  stream.isTTY = true;
  stream.setRawMode = () => stream;
  stream.resume = () => stream;
  stream.pause = () => stream;
  return stream;
}

test("runReorderInteractive rejects (instead of crashing) when the mutation lock cannot be acquired on save", async () => {
  runNew("bug", { project: "photon", title: "A", description: "A description." });
  // Simulate another aiqa process holding the workspace mutation lock.
  fs.writeFileSync(mutationLockPath(), `${process.pid} ${Date.now()}\n`);
  process.env.AIQA_GIT_LOCK_WAIT_MS = "200";
  try {
    const input = fakeTtyInput();
    const promise = runReorderInteractive({}, input, fakeOutput());
    input.emit("keypress", "", { name: "return" });
    await expect(promise).rejects.toThrow("Could not acquire");
  } finally {
    delete process.env.AIQA_GIT_LOCK_WAIT_MS;
    fs.rmSync(mutationLockPath(), { force: true });
  }
});

// Like fakeTtyInput, but records every setRawMode(...) call so tests can assert raw-mode was
// entered on start and restored (false) on cleanup — without changing the existing fakeTtyInput
// helper/tests above.
function fakeTtyInputWithRawModeSpy() {
  const stream = new EventEmitter() as any;
  const rawModeCalls: boolean[] = [];
  stream.isTTY = true;
  stream.setRawMode = (mode: boolean) => { rawModeCalls.push(mode); return stream; };
  stream.resume = () => stream;
  stream.pause = () => stream;
  return { stream, rawModeCalls };
}

test("runReorderInteractive: up/down navigation then return saves the new priority order", async () => {
  const idA = runNew("bug", { project: "photon", title: "A", description: "A description." });
  const idB = runNew("bug", { project: "photon", title: "B", description: "A description." });
  const idC = runNew("bug", { project: "photon", title: "C", description: "A description." });

  // Sanity check the initial priority order is creation order [A, B, C].
  expect(queryTasks({}).map((t) => t.id)).toEqual([idA, idB, idC]);

  const { stream: input } = fakeTtyInputWithRawModeSpy();
  const promise = runReorderInteractive({}, input, fakeOutput());

  // down, down, up, return -> selection walks A(0) -> B(1) -> C(2) -> B(1), which (per
  // applyReorder's splice-move semantics) works out to a final order of [B, A, C].
  input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "down" });
  input.emit("keypress", "", { name: "up" });
  input.emit("keypress", "", { name: "return" });

  await promise;

  expect(queryTasks({}).map((t) => t.id)).toEqual([idB, idA, idC]);
});

test("runReorderInteractive: 'q' quits without saving and restores raw mode", async () => {
  runNew("bug", { project: "photon", title: "A", description: "A description." });
  runNew("bug", { project: "photon", title: "B", description: "A description." });
  const before = queryTasks({}).map((t) => t.id);

  const { stream: input, rawModeCalls } = fakeTtyInputWithRawModeSpy();
  const promise = runReorderInteractive({}, input, fakeOutput());

  input.emit("keypress", "", { name: "down" }); // move selection around before quitting
  input.emit("keypress", "", { name: "q" });

  await promise;

  expect(queryTasks({}).map((t) => t.id)).toEqual(before);
  expect(rawModeCalls[0]).toBe(true);
  expect(rawModeCalls[rawModeCalls.length - 1]).toBe(false);
});

test("runReorderInteractive: Ctrl+C quits without saving and restores raw mode", async () => {
  runNew("bug", { project: "photon", title: "A", description: "A description." });
  runNew("bug", { project: "photon", title: "B", description: "A description." });
  const before = queryTasks({}).map((t) => t.id);

  const { stream: input, rawModeCalls } = fakeTtyInputWithRawModeSpy();
  const promise = runReorderInteractive({}, input, fakeOutput());

  input.emit("keypress", "", { name: "c", ctrl: true });

  await promise;

  expect(queryTasks({}).map((t) => t.id)).toEqual(before);
  expect(rawModeCalls[0]).toBe(true);
  expect(rawModeCalls[rawModeCalls.length - 1]).toBe(false);
});
