import maxLines from "./max-lines.js";
import maxLinesWarning from "./max-lines-warning.js";
import noGuardDisable from "./no-guard-disable.js";
import noInternalViMock from "./no-internal-vi-mock.js";
import noTicketRefs from "./no-ticket-refs.js";

export const plugin = {
  meta: { name: "corvo-guards" },
  rules: {
    "max-lines": maxLines,
    "max-lines-warning": maxLinesWarning,
    "no-guard-disable": noGuardDisable,
    "no-internal-vi-mock": noInternalViMock,
    "no-ticket-refs": noTicketRefs,
  },
};

const GENERATED = ["**/generated/**", "**/__generated__/**", "**/*.gen.*", "**/*.generated.*"];

// Rules that may not be turned off in a comment; existing violations go in
// eslint-suppressions.json instead.
export const GUARDED_RULES = [
  "corvo-guards/max-lines",
  "corvo-guards/max-lines-warning",
  "corvo-guards/no-internal-vi-mock",
  "corvo-guards/no-ticket-refs",
];

// No `files`: the guards apply to whatever the workspace's own config lints.
export default [
  { plugins: { "corvo-guards": plugin } },
  {
    ignores: GENERATED,
    rules: {
      "corvo-guards/max-lines": ["error", { max: 1000, step: 100 }],
      "corvo-guards/max-lines-warning": ["warn", { max: 500 }],
      "corvo-guards/no-ticket-refs": "error",
    },
  },
  {
    rules: {
      "corvo-guards/no-internal-vi-mock": "error",
      "corvo-guards/no-guard-disable": ["error", { rules: GUARDED_RULES }],
    },
  },
];
