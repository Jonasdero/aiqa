import { test, expect } from "bun:test";

// PERF finding: the live board poll (setInterval(pollBoard, 3000)) used to keep firing every 3s
// forever regardless of tab visibility -- pollBoard's own `document.hidden` check only skipped the
// resulting fetch, it never stopped the timer itself. This locks in the fix: a `visibilitychange`
// listener that clears the interval the moment the tab is hidden, and restarts it the moment the
// tab is visible again, so a backgrounded tab stops waking up on this timer at all.

// See main.test.ts's fakeElement for why this needs setAttribute/dataset/className/appendChild --
// main.ts's Task B aria-live setup calls these at import time on document.createElement's result.
const fakeElement = () => ({
  querySelector: () => null,
  querySelectorAll: () => [],
  addEventListener: () => {},
  removeEventListener: () => {},
  setAttribute: () => {},
  appendChild: (child: unknown) => child,
  dataset: {} as Record<string, string>,
  className: "",
  textContent: "",
  set innerHTML(_: string) {},
  get innerHTML() {
    return "";
  },
});

const docListeners: Record<string, () => void> = {};
const fakeDocument = {
  querySelector: () => fakeElement(),
  addEventListener: (type: string, cb: () => void) => {
    docListeners[type] = cb;
  },
  removeEventListener: () => {},
  activeElement: null,
  contains: () => false,
  createElement: () => fakeElement(),
  body: fakeElement(),
  hidden: false,
};
(globalThis as any).document = fakeDocument;
(globalThis as any).window = { addEventListener: () => {}, removeEventListener: () => {} };
(globalThis as any).location = { hash: "" };
(globalThis as any).fetch = () => Promise.reject(new Error("network disabled in tests"));

let intervalCalls = 0;
let clearCalls = 0;
const realSetInterval = setInterval;
const realClearInterval = clearInterval;
(globalThis as any).setInterval = (fn: () => void, ms: number) => {
  intervalCalls++;
  return realSetInterval(fn, ms);
};
(globalThis as any).clearInterval = (id: unknown) => {
  clearCalls++;
  return realClearInterval(id as any);
};

// A plain string-literal specifier gets statically resolved (and type-checked) by tsc, which would
// reject the `?...` cache-busting suffix below as "Cannot find module". Building the specifier from
// a non-literal expression makes tsc treat this import() as `Promise<any>` (no module resolution)
// while Bun still resolves it at runtime -- the suffix forces a FRESH module instance instead of the
// cached one another test file in this same run may have already imported main.ts through.
const mainModuleUrl = "../../../src/server/ui/main" + "?poll-visibility-test";
await import(mainModuleUrl);

test("live poll: a visibilitychange to hidden stops the timer, and back to visible restarts it", () => {
  const callsAtBoot = intervalCalls;
  expect(callsAtBoot).toBeGreaterThan(0);

  fakeDocument.hidden = true;
  docListeners.visibilitychange();
  expect(clearCalls).toBe(1);

  fakeDocument.hidden = false;
  docListeners.visibilitychange();
  expect(intervalCalls).toBe(callsAtBoot + 1);
});
