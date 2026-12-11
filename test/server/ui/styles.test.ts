import { test, expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";

// The UI follows the system colour scheme: every colour token is a light-dark() pair. This test
// reads the tokens out of styles.css and runs the WCAG contrast math on both halves of each pair,
// so a token edit that drops text below AA fails here in the scheme the author did not look at.

const css = fs.readFileSync(path.join(import.meta.dir, "../../../src/server/ui/styles.css"), "utf8");

type Scheme = 0 | 1; // 0 = light, 1 = dark

// Linear-light sRGB of one colour: `oklch(L C H)`, `#rgb`, or `#rrggbb`.
function linearRgb(color: string): [number, number, number] {
  const hex = color.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (hex) {
    const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join("") : hex[1];
    return [0, 2, 4].map((i) => {
      const c = parseInt(h.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    }) as [number, number, number];
  }
  const m = color.match(/^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/);
  if (!m) throw new Error(`unsupported colour: ${color}`);
  const [L, C, H] = [Number(m[1]), Number(m[2]), (Number(m[3]) * Math.PI) / 180];
  const a = C * Math.cos(H);
  const b = C * Math.sin(H);
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const mm = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const clamp = (v: number) => Math.min(1, Math.max(0, v));
  return [
    clamp(4.0767416621 * l - 3.3077115913 * mm + 0.2309699292 * s),
    clamp(-1.2684380046 * l + 2.6097574011 * mm - 0.3413193965 * s),
    clamp(-0.0041960863 * l - 0.7034186147 * mm + 1.707614701 * s),
  ];
}

function token(name: string, scheme: Scheme): string {
  const m = css.match(new RegExp(`--${name}: ([^;]+);`));
  if (!m) throw new Error(`--${name} not found in styles.css`);
  const alias = m[1].match(/^var\(--([\w-]+)\)$/);
  if (alias) return token(alias[1], scheme);
  const pair = m[1].match(/^light-dark\((oklch\([^)]*\)|#\w+), (oklch\([^)]*\)|#\w+)\)$/);
  if (!pair) throw new Error(`--${name} is not a light-dark() pair: ${m[1]}`);
  return pair[scheme + 1];
}

function contrast(fg: string, bg: string, scheme: Scheme): number {
  const lum = (name: string) => {
    const [r, g, b] = linearRgb(token(name, scheme));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const AA_NORMAL_TEXT = 4.5;
const SURFACES = ["bg", "side", "surface", "sunken"];
const STATUSES = [
  "backlog", "ready_for_ai", "in_progress", "ready_for_manual_test", "manual_test_failed", "needs_regression",
  "ready_for_final_review", "verifying", "rolled_back", "done", "blocked", "archived",
];
// Each pair is a text colour and a background that the stylesheet puts it on.
const PAIRS: [string, string][] = [
  ...SURFACES.flatMap((s): [string, string][] => [["fg", s], ["fg-muted", s]]),
  ["accent", "surface"], ["accent", "bg"], ["accent", "accent-bg"], ["on-solid", "accent"],
  ["pass", "surface"], ["pass", "bg"], ["pass", "pass-bg"], ["on-solid", "pass"],
  ["fail", "surface"], ["fail", "bg"], ["fail", "fail-bg"],
  ["wait", "surface"], ["wait", "bg"], ["wait", "wait-bg"],
  ["fg", "fail-bg"], ["fg", "wait-bg"], ["fg", "accent-bg"], ["surface", "fg"],
  ...STATUSES.flatMap((s): [string, string][] => [[`status-${s}`, "surface"], [`status-${s}`, "sunken"]]),
  ...["low", "med", "high", "regulated"].map((r): [string, string] => [`risk-${r}`, "surface"]),
];

for (const scheme of [0, 1] as const) {
  const label = scheme === 0 ? "light" : "dark";
  test(`styles.css: text colours meet WCAG AA (4.5:1) on their backgrounds in the ${label} scheme`, () => {
    const low = PAIRS.map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: contrast(fg, bg, scheme) })).filter(
      (p) => p.ratio < AA_NORMAL_TEXT,
    );
    expect(low).toEqual([]);
  });
}

test("styles.css: the contrast math matches the known black-on-white ratio", () => {
  const [r, g, b] = linearRgb("oklch(0 0 0)");
  expect(r + g + b).toBe(0);
  expect(linearRgb("#fff")).toEqual([1, 1, 1]);
  expect(linearRgb("oklch(1 0 0)").every((c) => c > 0.999)).toBe(true);
});

// A status name renders in the casing that statusLabel() gives it. An uppercase transform made the
// board columns their widest and the labels harder to read.
test("styles.css: no rule transforms text case", () => {
  expect(css).not.toContain("text-transform");
});

test("styles.css: no rule forces a minimum page width or blurs what is behind an overlay", () => {
  expect(css).not.toMatch(/min-width:\s*1100px/);
  expect(css).not.toContain("backdrop-filter");
});
