import path from "node:path";

// Built once per process and cached — a fresh `aiqa serve` invocation always rebuilds from source
// (no stale bundle across restarts), but repeated requests within one server lifetime reuse it.
let cached: string | null = null;

export async function buildUiBundle(): Promise<string> {
  if (cached !== null) return cached;
  const result = await Bun.build({
    entrypoints: [path.join(import.meta.dir, "ui", "main.ts")],
    target: "browser",
    minify: false,
  });
  if (!result.success) {
    const messages = result.logs.map((l) => l.message).join("\n");
    throw new Error(`UI bundle build failed:\n${messages}`);
  }
  const [artifact] = result.outputs;
  cached = await artifact.text();
  return cached;
}
