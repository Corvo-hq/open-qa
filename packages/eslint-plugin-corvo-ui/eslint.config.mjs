import guards from "@corvo/eslint-config/guards";

export default [
  {
    files: ["**/*.mjs"],
    rules: { "no-unused-vars": "error", "no-undef": "error" },
    languageOptions: { globals: { console: "readonly" } },
  },
  ...guards,
];
