import { defineConfig } from "eslint/config";
import workspaceConfig from "@corvo/eslint-config";

const restricted =
  "^(?:playwright(?:-core)?(?:/|$)|@playwright/|e2b(?:/|$)|@e2b/|hono(?:/|$)|next(?:/|$)|@corvo/(?:qa-stage|qa|db)(?:/|$)|(?:\\.\\.?/)+(?:[^/]+/)*(?:qa-stage|db|apps/qa)(?:/|$))";
const message =
  "qa-agents must run on both the host and the stage without application dependencies.";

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
