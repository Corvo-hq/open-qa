import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { expect, it } from "vitest";

function imports(source: string): string[] {
  const ast = ts.createSourceFile("probe.ts", source, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  function visit(node: ts.Node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    )
      names.push(node.moduleSpecifier.text);
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const arg = node.arguments[0];
      if (arg && ts.isStringLiteral(arg)) names.push(arg.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return names;
}
const isConsumer = (name: string) =>
  /(?:^|\/)\.qa(?:\/|$)|(?:^|\/)scripts\/accounts(?:\/|$)/.test(name);

it("finds static, re-export and dynamic consumer imports", () => {
  expect(
    imports(
      'import "../../.qa/hooks/sample"; export { x } from "../scripts/accounts/a"; import("../../.qa/hooks/a"); require("../../.qa/a");'
    ).filter(isConsumer)
  ).toHaveLength(4);
});

it("keeps framework runtime imports independent of the repository consumer", async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const files = await readdir(join(root, "src"), { recursive: true });
  for (const file of files.filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))) {
    const source = await readFile(join(root, "src", file), "utf8");
    expect(imports(source).filter(isConsumer), file).toEqual([]);
  }
  const assembly = await readFile(join(root, "src/engine.ts"), "utf8");
  expect(assembly).not.toMatch(/ExampleAuth|QA_PRODUCT_|QA_TELEGRAM_PRODUCT_/);
  const runner = await readFile(join(root, "src/hooks/runner.ts"), "utf8");
  expect(runner).not.toMatch(
    /ExampleAuth|app-user|auth\.sign-in|telegram\.(?:check|restore)|webhook-alert/
  );
});
