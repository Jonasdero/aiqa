import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

const REPO_ROOT = path.resolve(import.meta.dir, "..");

function runLint(cwd: string, args: string[], maxWarnings: number) {
  const result = Bun.spawnSync(
    ["bunx", "eslint", ...args, `--max-warnings=${maxWarnings}`],
    { cwd, env: process.env as Record<string, string> },
  );
  return {
    exitCode: result.exitCode,
    stdout: new TextDecoder().decode(result.stdout),
    stderr: new TextDecoder().decode(result.stderr),
  };
}

test("eslint.config.js exists and package.json exposes a lint script", () => {
  expect(fs.existsSync(path.join(REPO_ROOT, "eslint.config.js"))).toBe(true);
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  expect(pkg.scripts.lint).toBeDefined();
  expect(pkg.scripts.lint).toContain("eslint");
});

// Timeout: this shells out to a real `bun run lint` over the whole repo.
// Measured standalone at ~5s and growing as the repo grows; bun's 5000ms
// default per-test timeout is already too tight and flakes under load
// (observed up to ~9.8s). 30s is deliberately generous headroom, not a
// tight bound — do not tighten this back down as the repo grows.
test(
  "bun run lint succeeds (exit 0) against the real repo",
  () => {
    const result = Bun.spawnSync(["bun", "run", "lint"], {
      cwd: REPO_ROOT,
      env: process.env as Record<string, string>,
    });
    expect(result.exitCode).toBe(0);
  },
  30_000,
);

// Fixtures are written under the repo root (not the OS tmp dir) because the
// flat config's `eslint.config.js` imports `typescript-eslint`/`@eslint/js`
// which resolve relative to the repo's own node_modules, and eslint refuses
// to lint paths outside its detected base path.
function withFixture(relativeName: string, contents: string, fn: (relPath: string) => void) {
  const dir = fs.mkdtempSync(path.join(REPO_ROOT, ".tmp-lint-fixture-"));
  const relDir = path.relative(REPO_ROOT, dir);
  const filePath = path.join(dir, relativeName);
  fs.writeFileSync(filePath, contents);
  try {
    fn(path.join(relDir, relativeName));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("lint config flags an unused variable in a fixture file", () => {
  withFixture(
    "bad.ts",
    "function example(): number {\n  const unused = 1;\n  return 2;\n}\nexample();\n",
    (relPath) => {
      const result = runLint(REPO_ROOT, [relPath], 0);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toContain("no-unused-vars");
    },
  );
});

test("lint config passes a clean fixture file with zero problems", () => {
  withFixture(
    "good.ts",
    "export function add(a: number, b: number): number {\n  return a + b;\n}\n",
    (relPath) => {
      const result = runLint(REPO_ROOT, [relPath], 0);
      expect(result.exitCode).toBe(0);
    },
  );
});
