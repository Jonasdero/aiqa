export function parseFlags(args: string[]): {
  flags: Record<string, string | boolean>;
} {
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const eqIndex = arg.indexOf("=");
    if (eqIndex !== -1) {
      // Unambiguous escape hatch: --key=value, so a value that itself starts with
      // "--" (e.g. --note="--force flag was broken") is never misread as a flag.
      const key = arg.slice(2, eqIndex);
      flags[key] = arg.slice(eqIndex + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = args[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { flags };
}
