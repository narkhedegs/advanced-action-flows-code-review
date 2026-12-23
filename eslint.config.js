import eslint from "@eslint/js";
import prettierConfig from "eslint-config-prettier";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    "node_modules",
    "flows/**/flow.js",
    "demo/scenarios/**/flow.js",
  ]),
  eslint.configs.recommended,
  tseslint.configs.recommended,
  prettierConfig,
);
