import { defineConfig } from "eslint/config";
import workspaceConfig from "@corvo/eslint-config";

const restricted = "^(?:@corvo/qa-stage(?:/|$)|(?:\\.\\.?/)+(?:[^/]+/)*qa-stage(?:/|$))";
const message = "qa must communicate with the stage over HTTP using the engine protocol.";

export default defineConfig([
  ...workspaceConfig,
  {
    files: ["testbed/app.js"],
    languageOptions: {
      globals: Object.fromEntries(
        [
          "document",
          "window",
          "localStorage",
          "fetch",
          "console",
          "setTimeout",
          "IntersectionObserver",
          "URLSearchParams",
          "location",
          "Notification",
        ].map((name) => [name, "readonly"])
      ),
    },
  },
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
