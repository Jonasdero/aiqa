import { exportAllProjections } from "../core/store";
export function runExport(target: string): void {
  if (target !== "markdown") throw new Error(`Unknown export target: ${target}`);
  const c = exportAllProjections();
  console.log(`Exported ${c.tasks} task projection(s), ${c.regressions} regression projection(s), and ${c.papercuts} papercut projection(s).`);
}
