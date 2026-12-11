// Minimal ESLint flat config for this TypeScript/Bun codebase.
//
// Scope is intentionally narrow: correctness-adjacent rules (unused vars,
// no-undef equivalents, etc.), not stylistic bikeshedding. `no-undef` itself
// is disabled for TS files since the TypeScript compiler already catches
// undefined-identifier errors more reliably than ESLint can.
import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["node_modules/**", "dist/**", "docs/**", "*.md"],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["**/*.ts"],
    rules: {
      // TypeScript already reports undefined identifiers; avoid duplicate/noisy reports.
      "no-undef": "off",

      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/no-explicit-any": "error",
      "no-unused-vars": "off",
      "@typescript-eslint/no-require-imports": "error",

      "preserve-caught-error": "error",
      "@typescript-eslint/no-unused-expressions": "error",
    },
  },
  {
    files: ["test/**/*.ts"],
    rules: {
      // Test helpers/fixtures commonly use `any` and intentionally-unused args.
      "@typescript-eslint/no-explicit-any": "off",
    },
  },
);
