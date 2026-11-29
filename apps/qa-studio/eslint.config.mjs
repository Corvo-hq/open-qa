import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";
import qaCopy from "@corvo/eslint-plugin-corvo-ui/copy";
import qaDesign from "@corvo/eslint-plugin-corvo-ui/design";
const UI_RULES = {
  "qa-copy/no-dash": "error",
  "qa-copy/no-three-dots": "error",
  "qa-copy/no-all-caps-text": "error",
  "qa-copy/no-title-case-label": "error",
  "qa-copy/no-banned-class": "error",
  "qa-copy/no-banned-words": "error",
  "qa-copy/no-exclamation": "error",
  "qa-copy/no-toast-error": "error",
  "qa-copy/no-locale-format": "error",
  "qa-design/no-case-class": "error",
  "qa-design/type-scale": "error",
  "qa-design/no-raw-colour": "error",
  "qa-design/no-motion-class": "error",
  "qa-design/no-old-token": "error",
  "qa-design/no-dark-variant": "error",
  "qa-design/no-success-colour": "error",
};

export default defineConfig([
  ...nextVitals,
  ...nextTs,
  globalIgnores([".next/**", "public/replay-runtime/**", "next-env.d.ts"]),
  {
    files: ["app/**/*.{ts,tsx}", "src/**/*.{ts,tsx}"],
    ignores: ["**/*.test.ts"],
    plugins: { "qa-copy": qaCopy, "qa-design": qaDesign },
    rules: { ...UI_RULES, "qa-copy/no-separator": "error" },
  },
  {
    files: ["src/ui/lib/format-time.ts"],
    rules: { "qa-copy/no-locale-format": "off" },
  },
  {
    files: ["src/ui/kit/dot.tsx", "src/ui/kit/status-pill-client.tsx"],
    rules: { "qa-design/no-success-colour": "off" },
  },
]);
