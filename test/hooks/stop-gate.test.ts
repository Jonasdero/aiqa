import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

// The Stop hook is a shell script with its own plain-bash harness. This test runs the harness so
// that the repo gate and CI cover the hook.
test("hooks/aiqa-stop-gate.sh passes its shell harness", () => {
  const result = spawnSync("bash", [join(import.meta.dir, "../../hooks/test-aiqa-stop-gate.sh")], { encoding: "utf8" });
  expect(result.stdout + result.stderr).toContain("failed: 0");
  expect(result.status).toBe(0);
});
