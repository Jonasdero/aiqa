import { expect, test } from "bun:test";
import { assertMacOS, defaultReadClipboardPng } from "../src/core/clipboard";

test.skipIf(process.platform !== "darwin")(
  "defaultReadClipboardPng decodes hex from the clipboard AppleScript output, collapsing scattered whitespace",
  () => {
    const expected = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad, 0xbe, 0xef]);
    const hex = expected.toString("hex");
    const raw = `«data PNGf${hex.slice(0, 4)}\n  ${hex.slice(4, 8)}\n\t${hex.slice(8)}»`;
    const fakeExecFn = (_cmd: string, _args: string[]) => raw;

    expect(defaultReadClipboardPng(fakeExecFn)).toEqual(expected);
  }
);

test.skipIf(process.platform !== "darwin")(
  "defaultReadClipboardPng returns null when the clipboard is empty",
  () => {
    const fakeExecFn = (_cmd: string, _args: string[]) => "";
    expect(defaultReadClipboardPng(fakeExecFn)).toBeNull();
  }
);

test("assertMacOS does not throw on darwin", () => {
  expect(() => assertMacOS("darwin")).not.toThrow();
});

test("assertMacOS throws a clear, platform-naming error on non-macOS platforms", () => {
  expect(() => assertMacOS("linux")).toThrow(
    "Reading the clipboard is only supported on macOS. Use `aiqa attach <id> --file <path>` instead."
  );
  expect(() => assertMacOS("win32")).toThrow(/only supported on macOS/);
});
