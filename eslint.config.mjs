import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig([
  js.configs.recommended,
  ...tseslint.configs.recommended,
  // packages/shared/src holds byte-identical copies of gdgoc-web files, linted there under its own config.
  globalIgnores(["node_modules/**", "drizzle/meta/**", "packages/shared/src/**"]),
]);
