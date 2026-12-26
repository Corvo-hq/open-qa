import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, relative, basename } from "node:path";

export interface AssertionSite {
  file: string;
  line: number;
  column: number;
  endLine: number;
  source: string;
  requirements: string[];
  matcher: string;
  before: string;
  call: string;
  after: string;
  inverse: string;
  poll: boolean;
  subject: string;
  options: string;
  expected: string[];
  negative: boolean;
}
export function inspectSpec(spec: string) {
  const sites: AssertionSite[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  function inspect(file: string) {
    if (seen.has(file)) return;
    seen.add(file);
    const source = ts.createSourceFile(
      file,
      readFileSync(file, "utf8"),
      ts.ScriptTarget.Latest,
      true
    );
    const expects = new Set(["expect"]);
    const tests = new Set(["test", "it"]);
    for (const node of source.statements) {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier)) continue;
      const from = node.moduleSpecifier.text;
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named))
        for (const entry of named.elements)
          if ((entry.propertyName ?? entry.name).text === "expect") expects.add(entry.name.text);
          else if ((entry.propertyName ?? entry.name).text === "test") tests.add(entry.name.text);
      if (from.startsWith(".")) {
        const base = resolve(dirname(file), from);
        const stem = base.replace(/\.[cm]?js$/, "");
        const imported = [
          base,
          ...[".ts", ".js", ".mts", ".mjs", ".cts", ".cjs", "/index.ts", "/index.js"].map(
            (ext) => stem + ext
          ),
        ].find((p) => /\.[cm]?[jt]s$/.test(p) && existsSync(p));
        if (imported) inspect(imported);
      }
    }
    function visit(node: ts.Node) {
      const position = source.getLineAndCharacterOfPosition(node.getStart(source));
      const diagnostic = (why: string) =>
        problems.push(`${relative(process.cwd(), file)}:${position.line + 1} ${why}`);
      if (ts.isCatchClause(node) && !endsWithThrow(node.block))
        diagnostic("catch may swallow errors");
      if (ts.isCallExpression(node)) {
        const name = node.expression;
        if (ts.isIdentifier(name) && tests.has(name.text)) {
          const body = node.arguments.at(-1);
          if (
            body &&
            (ts.isArrowFunction(body) || ts.isFunctionExpression(body)) &&
            !mayAssert(body.body, expects)
          )
            diagnostic("test contains no expect or assertion helper");
        }
        if (ts.isPropertyAccessExpression(name)) {
          if (["skip", "fixme", "fail", "only"].includes(name.name.text))
            diagnostic("excluded or expected-failure test: " + name.name.text);
          if (name.name.text === "catch") {
            const callback = node.arguments[0];
            if (
              !callback ||
              !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) ||
              !ts.isBlock(callback.body) ||
              !endsWithThrow(callback.body)
            )
              diagnostic("catch may swallow errors");
          }
          if (["route", "routeFromHAR"].includes(name.name.text)) {
            const handler = node.arguments[1];
            if (!handler || !isPassThrough(handler))
              diagnostic("route can replace an application response");
          }
          const negative =
            ts.isPropertyAccessExpression(name.expression) && name.expression.name.text === "not";
          const receiver = negative
            ? (name.expression as ts.PropertyAccessExpression).expression
            : name.expression;
          if (ts.isCallExpression(receiver)) {
            const callee = receiver.expression;
            const root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
            if (
              ts.isIdentifier(root) &&
              expects.has(root.text) &&
              (root === callee ||
                /^(soft|poll)$/.test((callee as ts.PropertyAccessExpression).name.text))
            ) {
              const line = position.line + 1;
              const sourceText = node.getText(source);
              const offset = node.getStart(source);
              const method = name.name.getStart(source) - offset - 1;
              const before = sourceText.slice(0, receiver.getStart(source) - offset);
              const after = sourceText.slice(receiver.end - offset);
              const comment = source.text
                .slice(0, node.getStart(source))
                .split(/\r?\n/)
                .reverse()
                .find((s) => s.trim() && !/^\s*(?:await\s*)?$/.test(s));
              let requirements: string[] = [];
              if (comment?.trim().startsWith("// Requirement: ")) {
                try {
                  const values: unknown = JSON.parse(comment.trim().slice(16));
                  if (Array.isArray(values) && values.every((v) => typeof v === "string"))
                    requirements = values;
                } catch {
                  diagnostic("invalid requirement annotation");
                }
              }
              sites.push({
                file,
                line,
                column: position.character + 1,
                endLine: source.getLineAndCharacterOfPosition(node.end).line + 1,
                source: sourceText,
                requirements,
                matcher: name.name.text,
                before,
                call: callee.getText(),
                after,
                inverse: negative
                  ? after.slice(4)
                  : after.slice(0, method - (receiver.end - offset)) +
                    ".not" +
                    sourceText.slice(method),
                poll: ts.isPropertyAccessExpression(callee) && callee.name.text === "poll",
                subject: receiver.arguments[0]?.getText() ?? "",
                options: receiver.arguments[1]?.getText() ?? "",
                expected: node.arguments.map((a) => a.getText()),
                negative,
              });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  inspect(resolve(spec));
  if (!sites.length) problems.push(basename(spec) + " contains no recognizable expect assertions");
  return { sites, problems };
}
// A user helper can contain the assertion in another module. The reporter
// also checks that such a helper actually executed a matcher in the test.
function mayAssert(node: ts.Node, expects: Set<string>): boolean {
  if (ts.isCallExpression(node)) {
    const callee = node.expression;
    if (ts.isIdentifier(callee)) return true;
    if (ts.isPropertyAccessExpression(callee)) {
      const root = callee.expression.getText().split(/[.(]/)[0]!;
      if (expects.has(root) || !["page", "context", "browser", "test", "console"].includes(root))
        return true;
    }
  }
  return ts.forEachChild(node, (child) => mayAssert(child, expects) || undefined) === true;
}
function endsWithThrow(block: ts.Block) {
  const last = block.statements.at(-1);
  return !!last && ts.isThrowStatement(last);
}
function isPassThrough(handler: ts.Node) {
  if (!ts.isArrowFunction(handler) && !ts.isFunctionExpression(handler)) return false;
  const route = handler.parameters[0]?.name.getText();
  let allowed = false,
    unknown = false;
  function visit(node: ts.Node) {
    if (ts.isIdentifier(node) && node.text === route) {
      if (ts.isParameter(node.parent)) return;
      const access = node.parent;
      if (
        !ts.isPropertyAccessExpression(access) ||
        !["abort", "continue", "fallback", "request"].includes(access.name.text)
      )
        unknown = true;
      else if (access.name.text !== "request") {
        if (
          !ts.isCallExpression(access.parent) ||
          (access.parent.arguments.length && access.name.text !== "abort")
        )
          unknown = true;
        allowed = true;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(handler);
  return allowed && !unknown;
}
