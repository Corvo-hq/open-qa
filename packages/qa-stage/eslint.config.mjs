import { defineConfig } from "eslint/config";
import workspaceConfig from "@corvo/eslint-config";

const restricted =
  "^(?:e2b(?:/|$)|@e2b/|@corvo/db(?:/|$)|@corvo/qa(?:/|$)|(?:\\.\\.?/)+(?:[^/]+/)*(?:db|apps/qa)(?:/|$))";
const message = "qa-stage must not know its executor or application store.";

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
