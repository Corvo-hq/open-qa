import { defineConfig } from "eslint/config";
import workspaceConfig from "@corvo/eslint-config";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath, URL } from "node:url";

const restricted =
  "^(?:playwright(?:-core)?(?:/|$)|@playwright/|e2b(?:/|$)|@e2b/|@anthropic-ai/|openai(?:/|$)|@openai/|(?:node:)?child_process(?:/|$)|hono(?:/|$)|next(?:/|$)|@corvo/(?!qa-engine(?:/|$)))";
const message = "qa-engine must depend on ports, never on adapters or apps.";

const packageDirectory = fileURLToPath(new URL(".", import.meta.url));
const internalRelativeImports = {
  meta: {
    type: "problem",
    schema: [],
    messages: { external: "qa-engine relative imports must stay inside its package." },
  },
  create(context) {
    function check(node) {
      const specifier = node.source?.value;
      if (typeof specifier !== "string" || (!specifier.startsWith(".") && !isAbsolute(specifier)))
        return;
      const target = relative(packageDirectory, resolve(dirname(context.filename), specifier));
      if (target === ".." || target.startsWith(`..${sep}`) || isAbsolute(target)) {
        context.report({ node: node.source, messageId: "external" });
      }
    }
    return {
      ImportDeclaration: check,
      ExportNamedDeclaration: check,
      ExportAllDeclaration: check,
      ImportExpression: check,
      TSImportType: check,
    };
  },
};

export default defineConfig([
  ...workspaceConfig,
  // The test lints deliberately invalid fixtures as normal source files.
  { ignores: ["fixtures/**"] },
  {
    files: ["src/**/*.{ts,mts,cts,tsx}"],
    plugins: { "qa-engine": { rules: { "internal-relative-imports": internalRelativeImports } } },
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
      "qa-engine/internal-relative-imports": "error",
    },
  },
]);
