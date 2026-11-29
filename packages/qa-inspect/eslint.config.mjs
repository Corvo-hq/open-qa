import { defineConfig } from "eslint/config";
import { builtinModules } from "node:module";
import workspaceConfig from "@corvo/eslint-config";
const builtins = builtinModules.map((name) => name.replace(/^node:/, "")).join("|");
const restricted = `^(?:node:|(?:${builtins})(?:/|$)|@corvo/(?!qa-engine/protocol$)|(?:\\.\\.?/)+(?:[^/]+/)*(?:apps|packages|qa-stage|qa-engine|qa-agents|db)(?:/|$)|.*(?:^|/)server(?:/|$))`;
export default defineConfig([
  ...workspaceConfig,
  {
    files: ["src/**/*.{ts,mts,cts,tsx}"],
    ignores: ["src/server/**", "src/**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: restricted,
              message: "Use the separate qa-inspect/server entry for filesystem access.",
            },
          ],
        },
      ],
      "no-restricted-syntax": [
        "error",
        {
          selector: `:matches(ImportExpression, TSImportType)[source.value=/${restricted.replaceAll("/", "\\/")}/]`,
          message: "The projection must remain browser safe.",
        },
        {
          selector: "ImportExpression[source.type!='Literal']",
          message: "Use a literal import target.",
        },
      ],
    },
  },
]);
