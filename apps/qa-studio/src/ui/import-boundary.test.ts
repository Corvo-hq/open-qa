import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const SRC = import.meta.dirname;
const allowedExternal = new Set([
  "@radix-ui/react-dialog",
  "@radix-ui/react-select",
  "@radix-ui/react-slot",
  "@radix-ui/react-use-controllable-state",
  "class-variance-authority",
  "clsx",
  "lucide-react",
  "radix-ui",
  "react",
  "react-dom",
  "sonner",
  "tailwind-merge",
]);

function imports(source: string): string[] {
  const file = ts.createSourceFile(
    "source.tsx",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  );
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push(node.moduleSpecifier.text);
    }
    if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    )
      found.push(node.argument.literal.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const arg = node.arguments[0];
      if (!arg || !ts.isStringLiteral(arg))
        throw new Error("Computed imports are not allowed in Studio UI");
      found.push(arg.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return found;
}

function allowed(specifier: string, file: string): boolean {
  return specifier.startsWith(".")
    ? path.resolve(path.dirname(file), specifier).startsWith(`${SRC}${path.sep}`)
    : allowedExternal.has(specifier);
}

it("keeps the server-safe constants available across the server boundary", () => {
  const rows: Array<[string, string]> = [
    ["components/button", "buttonVariants"],
    ["components/input", "FIELD_HEIGHT"],
    ["components/radio-group", "RADIO_DOT"],
    ["components/sonner", "TOAST_CLASS"],
    ["components/sonner", "TOAST_ACTION_CLASS"],
    ["kit/status-pill", "PILL_CLASS"],
    ["kit/skeleton", "SKELETON_DELAY_MS"],
    ["kit/skeleton", "STILL_LOADING_MS"],
    ["kit/phone-row", "PHONE_ROW_ACTION_PX"],
    ["kit/overflow-text", "isCut"],
  ];
  for (const [module, name] of rows) {
    let file = path.join(SRC, `${module}.tsx`);
    for (;;) {
      const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
      expect(
        source.statements.some(
          (node) =>
            ts.isExpressionStatement(node) &&
            ts.isStringLiteral(node.expression) &&
            node.expression.text === "use client"
        ),
        `${name} crosses the client boundary at ${file}`
      ).toBe(false);
      const forward = source.statements.find(
        (node): node is ts.ExportDeclaration =>
          ts.isExportDeclaration(node) &&
          !!node.exportClause &&
          ts.isNamedExports(node.exportClause) &&
          node.exportClause.elements.some((element) => element.name.text === name)
      );
      if (!forward) {
        expect(source.getText()).toMatch(new RegExp(`export (?:const|function) ${name}\\b`));
        break;
      }
      const specifier = forward.moduleSpecifier;
      if (!specifier || !ts.isStringLiteral(specifier)) throw new Error("Expected a module export");
      const target = path.resolve(path.dirname(file), specifier.text);
      file = existsSync(`${target}.ts`) ? `${target}.ts` : `${target}.tsx`;
    }
  }
});

it("rejects app, workspace, auth and framework dependencies", () => {
  for (const source of [
    'import x from "@/lib/auth";',
    'export * from "../../../apps/web/lib/shell";',
    'const x = import("@corvo/db");',
    'const x = require("next/headers");',
    'type X = import("next/navigation").AppRouterInstance;',
    'import { useWorkspace } from "@corvo/web/workspace";',
  ]) {
    expect(
      imports(source).every((specifier) => allowed(specifier, path.join(SRC, "theme.ts"))),
      source
    ).toBe(false);
  }
});

it("keeps every production source inside the Studio UI graph", () => {
  const files = readdirSync(SRC, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && /\.tsx?$/.test(entry.name) && !entry.name.includes(".test.")
  );
  expect(files.length).toBeGreaterThan(0);
  for (const entry of files) {
    expect(entry.name).toMatch(/\.tsx?$/);
    const file = path.join(entry.parentPath, entry.name);
    for (const specifier of imports(readFileSync(file, "utf8"))) {
      expect(allowed(specifier, file), `${file} imports ${specifier}`).toBe(true);
    }
  }
});

it("keeps app wiring independent of the Sample app UI package", () => {
  const root = path.resolve(SRC, "../..");
  const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  expect(pkg.dependencies).not.toHaveProperty("@corvo/ui");
  const css = readFileSync(path.join(root, "app/globals.css"), "utf8");
  expect(css).toContain('@source "../src/ui"');
  expect(css).toContain("../src/ui/styles/tokens.css");
  for (const file of ["app/globals.css", "next.config.ts", "scripts/manifest.mjs"]) {
    expect(readFileSync(path.join(root, file), "utf8")).not.toMatch(/@corvo\/ui|packages\/ui/);
  }
});
