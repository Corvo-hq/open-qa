import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const directories = {
  engine: "../",
  agents: "../../qa-agents/",
  stage: "../../qa-stage/",
  replay: "../../qa-replay/",
  inspect: "../../qa-inspect/",
  app: "../../../apps/qa/",
} as const;

const linters = new Map<keyof typeof directories, ESLint>();

async function lint(
  workspace: keyof typeof directories,
  source: string,
  filePath = "src/dependency-probe.ts"
) {
  let eslint = linters.get(workspace);
  if (!eslint) {
    eslint = new ESLint({
      cwd: fileURLToPath(new URL(directories[workspace], import.meta.url)),
    });
    linters.set(workspace, eslint);
  }
  const [result] = await eslint.lintText(source, { filePath });
  return result!.messages;
}

it.each([
  ["engine", "forbidden-import.ts", "no-restricted-imports"],
  ["engine", "forbidden-dynamic-import.mts", "no-restricted-syntax"],
  ["agents", "forbidden-agents-import.ts", "no-restricted-imports"],
  ["engine", "forbidden-workspace-import.ts", "no-restricted-imports"],
  ["engine", "forbidden-relative-import.ts", "qa-engine/internal-relative-imports"],
] as const)("rejects the %s fixture %s", async (workspace, filename, ruleId) => {
  const fixture = await readFile(new URL(`../fixtures/${filename}`, import.meta.url), "utf8");
  const extension = filename.endsWith(".mts") ? "mts" : "ts";
  expect(await lint(workspace, fixture, `src/dependency-probe.${extension}`)).toEqual([
    expect.objectContaining({ ruleId, severity: 2 }),
  ]);
});

describe.each([
  [
    "inspect",
    [
      "node:fs",
      "fs/promises",
      "child_process",
      "@corvo/qa-inspect/server",
      "./server",
      "./server/index",
      "@corvo/db",
      "../../qa-stage/src/index",
      "../../../apps/qa/src/cli",
    ],
  ],
  [
    "replay",
    [
      "node:fs",
      "fs/promises",
      "child_process",
      "playwright",
      "playwright-core",
      "@playwright/test",
      "@corvo/qa-engine",
      "@corvo/qa-engine/testing",
      "@corvo/qa-stage",
      "@corvo/db",
      "../../qa-stage/src/index",
      "../../../apps/qa/src/cli",
    ],
  ],
  [
    "engine",
    [
      "playwright",
      "playwright/test",
      "playwright-core",
      "@playwright/test",
      "e2b",
      "@e2b/code-interpreter",
      "@anthropic-ai/sdk",
      "openai",
      "openai/resources",
      "@openai/codex-sdk",
      "node:child_process",
      "child_process",
      "hono",
      "next/server",
      "@corvo/db/schema",
      "@corvo/sandbox",
      "@corvo/pi-adapter/src/index",
      "@corvo/future-workspace",
      "@corvo/qa-engine-other",
      "../../db/src/index",
      "@corvo/web",
      "@corvo/web/lib/auth",
      "@corvo/agent-server",
      "@corvo/agent-server/src/index",
      "@corvo/user-dashboard",
      "@corvo/user-dashboard/lib/auth",
      "@corvo/discord-gateway",
      "@corvo/discord-gateway/src/index",
      "@corvo/tg-webhook-proxy",
      "@corvo/tg-webhook-proxy/src/index",
      "@corvo/qa",
      "@corvo/qa-agents",
      "@corvo/qa-stage",
      "@corvo/qa-dashboard",
      "../../../apps/web/lib/auth",
      "../../qa-stage/src/index",
    ],
  ],
  [
    "agents",
    [
      "playwright",
      "playwright-core",
      "@playwright/test",
      "e2b",
      "@e2b/code-interpreter",
      "hono/client",
      "next/server",
      "@corvo/qa-stage",
      "@corvo/qa-stage/server",
      "@corvo/qa",
      "@corvo/qa/executors",
      "@corvo/db",
      "@corvo/db/schema",
      "../../qa-stage/src/index",
      "../../db/src/index",
      "../../../apps/qa/src/cli",
    ],
  ],
  [
    "stage",
    [
      "e2b",
      "@e2b/code-interpreter",
      "@corvo/db",
      "@corvo/db/schema",
      "@corvo/qa",
      "@corvo/qa/executors",
      "../../db/src/index",
      "../../../apps/qa/src/cli",
    ],
  ],
  [
    "app",
    [
      "@corvo/qa-stage",
      "@corvo/qa-stage/cli",
      "@corvo/qa-stage/server",
      "../../../packages/qa-stage/src/index",
    ],
  ],
] as const)("%s dependency boundary", (workspace, forbidden) => {
  describe.each(["ts", "mts", "cts", "tsx"])("%s sources", (extension) => {
    it.each(forbidden)("rejects %s", async (specifier) => {
      const filePath = `src/dependency-probe.${extension}`;
      const relative = workspace === "engine" && specifier.startsWith(".");
      expect(await lint(workspace, `import "${specifier}";`, filePath)).toEqual([
        expect.objectContaining({
          ruleId: relative ? "qa-engine/internal-relative-imports" : "no-restricted-imports",
          severity: 2,
        }),
      ]);
      expect(await lint(workspace, `await import("${specifier}");`, filePath)).toEqual([
        expect.objectContaining({
          ruleId: relative ? "qa-engine/internal-relative-imports" : "no-restricted-syntax",
          severity: 2,
        }),
      ]);
      expect(await lint(workspace, `export type T = import("${specifier}").T;`, filePath)).toEqual([
        expect.objectContaining({
          ruleId: relative ? "qa-engine/internal-relative-imports" : "no-restricted-syntax",
          severity: 2,
        }),
      ]);
    });
  });
});

it.each([
  ["inspect", ["@corvo/qa-engine/protocol", "./vocabulary", "./projection"]],
  [
    "engine",
    [
      "./index",
      "@corvo/qa-engine",
      "@corvo/qa-engine/protocol",
      "@corvo/qa-engine/testing",
      "node:fs",
      "vitest",
      "eslint",
    ],
  ],
  [
    "agents",
    ["@corvo/qa-engine/protocol", "@anthropic-ai/sdk", "@openai/codex-sdk", "node:child_process"],
  ],
  ["stage", ["@corvo/qa-engine/protocol", "@corvo/qa-agents", "playwright", "hono"]],
  ["app", ["@corvo/qa-engine", "@corvo/qa-engine/protocol", "@corvo/qa-agents", "e2b", "hono"]],
  [
    "replay",
    [
      "@corvo/qa-engine/protocol",
      "@rrweb/replay",
      "@rrweb/replay/dist/style.css",
      "./index",
      "vitest",
    ],
  ],
] as const)("allows the intended %s dependencies", async (workspace, allowed) => {
  for (const specifier of allowed) {
    for (const extension of ["ts", "mts", "cts", "tsx"]) {
      const filePath = `src/dependency-probe.${extension}`;
      expect(await lint(workspace, `import "${specifier}";`, filePath)).toEqual([]);
      expect(await lint(workspace, `await import("${specifier}");`, filePath)).toEqual([]);
      expect(await lint(workspace, `export type T = import("${specifier}").T;`, filePath)).toEqual(
        []
      );
    }
  }
});

it.each(["engine", "agents", "stage", "app", "replay", "inspect"] as const)(
  "%s rejects dynamic imports whose target cannot be checked statically",
  async (workspace) => {
    for (const expression of ['"play" + "wright"', "`playwright`", "specifier"]) {
      expect(await lint(workspace, `await import(${expression});`)).toEqual([
        expect.objectContaining({ ruleId: "no-restricted-syntax", severity: 2 }),
      ]);
    }
  }
);

it("resolves engine relative imports from the importing file", async () => {
  const filePath = "src/nested/dependency-probe.mts";
  for (const specifier of ["../index", "../../package.json"]) {
    expect(await lint("engine", `import "${specifier}";`, filePath)).toEqual([]);
    expect(await lint("engine", `await import("${specifier}");`, filePath)).toEqual([]);
    expect(await lint("engine", `export type T = import("${specifier}").T;`, filePath)).toEqual([]);
  }
  for (const source of [
    'import "../../../db/src/index";',
    'export * from "../../../db/src/index";',
    'export { db } from "../../../db/src/index";',
    'await import("../../../db/src/index");',
    'export type T = import("../../../db/src/index").T;',
  ]) {
    expect(await lint("engine", source, filePath)).toEqual([
      expect.objectContaining({ ruleId: "qa-engine/internal-relative-imports", severity: 2 }),
    ]);
  }
});

it.each(["engine", "agents", "stage", "app", "replay", "inspect"] as const)(
  "%s rejects CommonJS imports through the shared ESLint rules",
  async (workspace) => {
    for (const source of ['require("@corvo/db");', 'import db = require("@corvo/db");']) {
      expect(await lint(workspace, source)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ ruleId: "@typescript-eslint/no-require-imports", severity: 2 }),
        ])
      );
    }
  }
);

it("rejects absolute engine imports outside its package", async () => {
  const specifier = fileURLToPath(new URL("../../db/src/index.ts", import.meta.url));
  for (const source of [
    `import "${specifier}";`,
    `await import("${specifier}");`,
    `export type T = import("${specifier}").T;`,
  ]) {
    expect(await lint("engine", source)).toEqual([
      expect.objectContaining({ ruleId: "qa-engine/internal-relative-imports", severity: 2 }),
    ]);
  }
});

it.each(["protocol", "testing", "ports"])(
  "applies dependency boundaries in the %s subtree",
  async (subpath) => {
    for (const extension of ["ts", "mts", "cts", "tsx"]) {
      const filePath = `src/${subpath}/dependency-probe.${extension}`;
      expect(await lint("engine", 'import "playwright";', filePath)).toEqual([
        expect.objectContaining({ ruleId: "no-restricted-imports", severity: 2 }),
      ]);
      expect(await lint("engine", 'await import("@corvo/qa-stage");', filePath)).toEqual([
        expect.objectContaining({ ruleId: "no-restricted-syntax", severity: 2 }),
      ]);
      expect(
        await lint("engine", 'export type T = import("../../../qa-stage/src/index").T;', filePath)
      ).toEqual([
        expect.objectContaining({ ruleId: "qa-engine/internal-relative-imports", severity: 2 }),
      ]);
    }
  }
);

it("allows locating the stage CLI for a subprocess without importing stage code", async () => {
  expect(await lint("app", 'import.meta.resolve("@corvo/qa-stage/cli");')).toEqual([]);
});
