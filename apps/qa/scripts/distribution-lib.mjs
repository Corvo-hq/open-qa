import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

export const workspaces = [
  "packages/qa-engine",
  "packages/qa-agents",
  "packages/qa-stage",
  "packages/qa-inspect",
  "packages/qa-replay",
  "apps/qa",
  "apps/qa-studio",
];
export async function json(file) {
  return JSON.parse(await readFile(file, "utf8"));
}
export async function saveJson(file, data) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(data, null, 2) + "\n");
}
export async function files(root) {
  const result = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) result.push(...(await files(file)));
    else if (entry.isFile()) result.push(file);
    else throw new Error(`Unexpected linked build input: ${file}`);
  }
  return result;
}
export function javascript(file) {
  if (/\.d\.(ts|mts)$/.test(file)) return file;
  return file.replace(/\.mts$/, ".mjs").replace(/\.tsx?$/, ".js");
}
export function rewrite(source, filename, names, declaration = false) {
  const ast = ts.createSourceFile(filename, source, ts.ScriptTarget.Latest, true);
  const edits = [];
  function isModuleSpecifier(node) {
    const parent = node.parent;
    if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent))
      return parent.moduleSpecifier === node;
    if (ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)) return true;
    if (ts.isCallExpression(parent) && parent.arguments[0] === node)
      return (
        parent.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (parent.expression.getText(ast) === "tsImport" &&
          parent.arguments[1]?.getText(ast) === "import.meta.url") ||
        ["import.meta.resolve", "require", "require.resolve"].includes(
          parent.expression.getText(ast)
        )
      );
    return (
      ts.isNewExpression(parent) &&
      parent.expression.getText(ast) === "URL" &&
      parent.arguments?.[0] === node &&
      parent.arguments?.[1]?.getText(ast) === "import.meta.url"
    );
  }
  function visit(node) {
    if (ts.isStringLiteralLike(node) && isModuleSpecifier(node)) {
      let value = node.text;
      for (const [from, to] of names) {
        if (value === from || value.startsWith(from + "/")) value = to + value.slice(from.length);
      }
      if (value.startsWith(".")) {
        if (/\.(ts|tsx|mts)$/.test(value)) value = javascript(value);
        else if (!path.extname(value)) {
          const base = path.resolve(path.dirname(filename), value);
          const extensions = declaration ? [".d.ts", ".d.mts"] : [".ts", ".tsx", ".mts"];
          const direct = extensions.find((ext) => existsSync(base + ext));
          const index = extensions.find((ext) => existsSync(path.join(base, "index" + ext)));
          if (direct) value += direct.endsWith("mts") ? ".mjs" : ".js";
          else if (index) value += index.endsWith("mts") ? "/index.mjs" : "/index.js";
        }
      }
      if (value !== node.text) edits.push([node.getStart(ast), node.end, JSON.stringify(value)]);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  for (const [start, end, replacement] of edits.reverse())
    source = source.slice(0, start) + replacement + source.slice(end);
  return source;
}
export function publicManifest(pkg, names, version, catalog, bin) {
  const dependencies = {};
  for (const [name, spec] of Object.entries(pkg.dependencies ?? {})) {
    if (names.has(name)) dependencies[names.get(name)] = version;
    else if (spec.startsWith("catalog:")) {
      const group = spec.slice(8);
      dependencies[name] = (group ? catalog.catalogs[group] : catalog.catalog)[name];
    } else if (/^(workspace:|file:|link:)/.test(spec))
      throw new Error(`Private dependency: ${name}`);
    else dependencies[name] = spec;
    if (!dependencies[names.get(name) ?? name]) throw new Error(`Unresolved dependency: ${name}`);
  }
  const exports = Object.fromEntries(
    Object.entries(pkg.exports).map(([key, entry]) => {
      if (entry.endsWith(".json") || entry.endsWith(".mjs")) return [key, entry];
      return [
        key,
        {
          types: entry.replace(/\.ts$/, ".d.ts"),
          import: javascript(entry),
          default: javascript(entry),
        },
      ];
    })
  );
  return {
    name: names.get(pkg.name),
    version,
    type: "module",
    private: true,
    license: "Apache-2.0",
    engines: { node: ">=22.23.4 <23 || >=24.0.0 <25" },
    files: [
      "src",
      "scripts",
      "drizzle",
      "problem-matcher.json",
      "runtime",
      "studio-manifest.json",
      "THIRD_PARTY_NOTICES.md",
      "LICENSE",
      "NOTICE",
      "THIRD_PARTY.md",
    ],
    exports,
    ...(pkg.bin && {
      bin: Object.fromEntries(
        Object.entries(pkg.bin).map(([name, entry]) => [
          name === "open-qa" ? bin : `${bin}-studio`,
          javascript(entry),
        ])
      ),
    }),
    dependencies,
  };
}

export function containsBuildPath(content, source) {
  const escaped = source.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w.@+-])${escaped}(?![\\w.@+-])`).test(content);
}
