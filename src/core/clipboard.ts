import { execFileSync } from "node:child_process";

const PNG_CLIPBOARD_SCRIPT = "try\nreturn the clipboard as «class PNGf»\non error\nreturn \"\"\nend try";

// Clipboard-paste attach relies on `osascript`, which only exists on macOS. Extracted so it's
// directly unit-testable with a monkeypatched `process.platform`, rather than only reachable
// through a real ENOENT from a missing binary on other platforms.
export function assertMacOS(platform: string = process.platform): void {
  if (platform !== "darwin") {
    throw new Error(
      "Reading the clipboard is only supported on macOS. Use `aiqa attach <id> --file <path>` instead."
    );
  }
}

export function defaultReadClipboardPng(
  execFn: (cmd: string, args: string[]) => string = (cmd, args) =>
    execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim()
): Buffer | null {
  assertMacOS();
  const raw = execFn("osascript", ["-e", PNG_CLIPBOARD_SCRIPT]);
  if (!raw) return null;

  const hex = raw.replace(/^«data PNGf/, "").replace(/»$/, "").replace(/\s+/g, "");
  if (!hex) return null;

  return Buffer.from(hex, "hex");
}
