import { providerKeyPattern } from "@corvo/qa-engine/model-settings";
import enginePackage from "@corvo/qa-engine/package.json" with { type: "json" };
import ts from "typescript";
import { isAlias, isMap, isNode, isScalar, isSeq, LineCounter, parseDocument, visit } from "yaml";

export type FieldPath = (string | number)[];
export interface FlowSource {
  file: string;
  value: unknown;
  position(path: FieldPath, key?: boolean): { line: number; col: number };
}
export interface ValidationIssue {
  path: PropertyKey[];
  message: string;
  keys?: string[];
}

function fieldPath(path: PropertyKey[]): string {
  return (
    path
      .map((key, i) => (typeof key === "number" ? `[${key}]` : `${i ? "." : ""}${String(key)}`))
      .join("") || "$"
  );
}

export function sourceError(
  source: FlowSource,
  issue: ValidationIssue,
  prefix: FieldPath = []
): Error {
  const path = [
    ...prefix,
    ...issue.path.filter((key): key is string | number => typeof key !== "symbol"),
  ];
  const location = source.position(
    issue.keys?.length ? [...path, issue.keys[0]] : path,
    !!issue.keys?.length
  );
  return new Error(
    `${source.file}:${location.line}:${location.col} ${fieldPath(path)}: ${issue.message}`
  );
}

function rejectInlineCredentials(content: string) {
  if (providerKeyPattern.test(content))
    throw new Error(
      "Inline provider credentials are forbidden. Reference an environment variable using modelSettings.keyEnv."
    );
}

export function parseYamlSource(file: string, content: string): FlowSource {
  rejectInlineCredentials(content);
  const lineCounter = new LineCounter();
  const document = parseDocument(content, { lineCounter, strict: true, uniqueKeys: true });
  const source: FlowSource = {
    file,
    value: undefined,
    position(path, keyPosition = false) {
      let node: unknown = document.contents;
      for (const [index, key] of path.entries()) {
        let child: unknown;
        if (isMap(node)) {
          const pair = node.items.find((item) => isScalar(item.key) && item.key.value === key);
          child = keyPosition && index === path.length - 1 ? pair?.key : pair?.value;
        } else if (isSeq(node) && typeof key === "number") child = node.items[key];
        if (child === undefined) break;
        node = child;
      }
      return lineCounter.linePos(isNode(node) ? (node.range?.[0] ?? 0) : 0);
    },
  };
  const problem = [...document.errors, ...document.warnings][0];
  if (problem) {
    const loc = lineCounter.linePos(problem.pos[0]);
    throw new Error(`${file}:${loc.line}:${loc.col} $: ${problem.message.split("\n")[0]}`);
  }
  visit(document, (_, node) => {
    const message = isAlias(node)
      ? "YAML aliases are not supported; write the value directly"
      : isScalar(node) && node.tag && !node.tag.startsWith("tag:yaml.org,2002:")
        ? "custom YAML tags are not supported"
        : undefined;
    if (message && isNode(node)) {
      const loc = lineCounter.linePos(node.range?.[0] ?? 0);
      throw new Error(`${file}:${loc.line}:${loc.col} $: ${message}`);
    }
  });
  source.value = document.toJS({ maxAliasCount: 0 });
  return source;
}

export function parseTypeScriptSource(file: string, content: string): FlowSource {
  rejectInlineCredentials(content);
  const ast = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const offsets = new Map<string, number>();
  const source: FlowSource = {
    file,
    value: undefined,
    position(path) {
      while (!offsets.has(JSON.stringify(path)) && path.length) path = path.slice(0, -1);
      const loc = ast.getLineAndCharacterOfPosition(offsets.get(JSON.stringify(path)) ?? 0);
      return { line: loc.line + 1, col: loc.character + 1 };
    },
  };
  const fail = (node: ts.Node, path: FieldPath, message: string): never => {
    offsets.set(JSON.stringify(path), node.getStart(ast));
    throw sourceError(source, { path, message });
  };
  function checkProgram(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) ||
      ts.isImportEqualsDeclaration(node) ||
      ts.isImportTypeNode(node) ||
      (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) ||
      (ts.isIdentifier(node) &&
        ["require", "getBuiltinModule", "eval", "Function"].includes(node.text)) ||
      (ts.isElementAccessExpression(node) &&
        ts.isStringLiteral(node.argumentExpression) &&
        ["require", "getBuiltinModule", "eval", "Function"].includes(node.argumentExpression.text))
    )
      fail(
        node,
        ["run"],
        "flow lint rule: imports, require, getBuiltinModule, eval and Function are disallowed in run; this is not isolation"
      );
    ts.forEachChild(node, checkProgram);
  }
  function programFunction(node: ts.Node): () => Promise<void> {
    if (
      !(
        ts.isMethodDeclaration(node) ||
        ts.isArrowFunction(node) ||
        ts.isFunctionExpression(node)
      ) ||
      !node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword) ||
      ("asteriskToken" in node && node.asteriskToken)
    )
      return fail(node, ["run"], "run must be an async function");
    checkProgram(node);
    return async () => {
      throw new Error("Program flow must be loaded before execution");
    };
  }
  function literal(node: ts.Expression, path: FieldPath): unknown {
    offsets.set(JSON.stringify(path), node.getStart(ast));
    if (
      ts.isParenthesizedExpression(node) ||
      ts.isAsExpression(node) ||
      ts.isSatisfiesExpression(node)
    )
      return literal(node.expression, path);
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
    if (ts.isNumericLiteral(node)) return Number(node.text);
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (node.kind === ts.SyntaxKind.NullKeyword) return null;
    if (
      ts.isPrefixUnaryExpression(node) &&
      node.operator === ts.SyntaxKind.MinusToken &&
      ts.isNumericLiteral(node.operand)
    )
      return -Number(node.operand.text);
    if (ts.isArrayLiteralExpression(node))
      return node.elements.map((item, i) => literal(item, [...path, i]));
    if (ts.isObjectLiteralExpression(node)) {
      const entries: [string, unknown][] = [];
      const keys = new Set<string>();
      for (const property of node.properties) {
        if (
          !property.name ||
          (!ts.isIdentifier(property.name) &&
            !ts.isStringLiteral(property.name) &&
            !ts.isNumericLiteral(property.name))
        )
          return fail(
            property,
            path,
            "declarative flows do not support spread or computed properties"
          );
        const key = property.name.text;
        const childPath = [...path, key];
        if (keys.has(key)) fail(property, childPath, `duplicate field ${key}`);
        keys.add(key);
        if (path.length === 0 && key === "run") {
          offsets.set(JSON.stringify(childPath), property.getStart(ast));
          entries.push([
            key,
            programFunction(ts.isPropertyAssignment(property) ? property.initializer : property),
          ]);
          continue;
        }
        if (!ts.isPropertyAssignment(property))
          return fail(property, childPath, "functions and shorthand properties are not supported");
        entries.push([key, literal(property.initializer, childPath)]);
      }
      return Object.fromEntries(entries);
    }
    return fail(node, path, "declarative flows only accept literals");
  }
  // Parse diagnostics are exposed through getSyntacticDiagnostics rather than SourceFile's internal fields.
  const host = ts.createCompilerHost({ noResolve: true });
  host.getSourceFile = (name) => (name === file ? ast : undefined);
  const program = ts.createProgram([file], { noResolve: true, noLib: true }, host);
  const diagnostic = program.getSyntacticDiagnostics(ast)[0];
  if (diagnostic) {
    const loc = ast.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    throw new Error(
      `${file}:${loc.line + 1}:${loc.character + 1} $: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`
    );
  }
  let flow: ts.Expression | undefined;
  let importedDefineFlow = false;
  for (const statement of ast.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text === enginePackage.name &&
      statement.importClause?.namedBindings &&
      ts.isNamedImports(statement.importClause.namedBindings) &&
      statement.importClause.namedBindings.elements.length === 1 &&
      statement.importClause.namedBindings.elements.every(
        (item) => item.name.text === "defineFlow" && !item.propertyName && !item.isTypeOnly
      ) &&
      !statement.importClause.name &&
      !statement.importClause.isTypeOnly
    ) {
      importedDefineFlow = true;
      continue;
    }
    if (ts.isImportDeclaration(statement))
      fail(
        statement,
        [],
        `flow lint rule: required import: flows only allow import { defineFlow } from "${enginePackage.name}"; product imports from apps/* or packages/* are forbidden`
      );
    if (
      ts.isExportAssignment(statement) &&
      !statement.isExportEquals &&
      ts.isCallExpression(statement.expression) &&
      ts.isIdentifier(statement.expression.expression) &&
      statement.expression.expression.text === "defineFlow" &&
      statement.expression.arguments.length === 1 &&
      !flow
    ) {
      flow = statement.expression.arguments[0];
      continue;
    }
    fail(
      statement,
      [],
      "only export default defineFlow({...}) and the defineFlow import are supported"
    );
  }
  if (!flow)
    throw sourceError(source, { path: [], message: "expected export default defineFlow({...})" });
  if (!importedDefineFlow)
    throw sourceError(source, {
      path: [],
      message: `required import: import { defineFlow } from "${enginePackage.name}"`,
    });
  source.value = literal(flow, []);
  return source;
}
