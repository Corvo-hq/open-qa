import { defineConfig } from "eslint/config";
import { builtinModules } from "node:module";
import workspaceConfig from "@corvo/eslint-config";

const builtins = builtinModules.map((name) => name.replace(/^node:/, "")).join("|");
const restricted = `^(?:node:|(?:${builtins})(?:/|$)|playwright(?:-core)?(?:/|$)|@playwright/|@corvo/(?!qa-engine/protocol$)|(?:\\.\\.?/)+(?:[^/]+/)*(?:apps|packages|qa-stage|qa-engine|qa-agents|db)(?:/|$))`;
const message = "qa-replay is browser-only; its only workspace dependency is qa-engine/protocol.";

export default defineConfig([
  ...workspaceConfig,
  {
    files: ["src/**/*.{ts,mts,cts,tsx}"],
    rules: {
      "no-restricted-imports": ["error", { patterns: [{ regex: restricted, message }] }],
      "no-restricted-syntax": [
        "error",
        {
          selector: `:matches(ImportExpression, TSImportType)[source.value=/${restricted.replaceAll("/", "\\/")}/]`,
          message,
        },
        {
          selector: "ImportExpression[source.type!='Literal']",
          message: "Use a string literal so the QA dependency boundary can check dynamic imports.",
        },
      ],
    },
  },
]);
