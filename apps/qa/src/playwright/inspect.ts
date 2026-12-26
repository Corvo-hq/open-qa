import ts from "typescript";
import { existsSync, readFileSync } from "node:fs";
import { createRequire, isBuiltin } from "node:module";
import { basename, dirname, relative, resolve } from "node:path";

export interface Site {
  file: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  source: string;
}
export interface AssertionSite extends Site {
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
export interface ActionSite extends Site {
  method: string;
}
export const actionMethods = new Set([
  "goto",
  "goBack",
  "goForward",
  "reload",
  "click",
  "dblclick",
  "tap",
  "fill",
  "clear",
  "press",
  "pressSequentially",
  "type",
  "selectOption",
  "check",
  "uncheck",
  "setChecked",
  "setInputFiles",
  "dragTo",
  "dragAndDrop",
  "hover",
  "focus",
  "blur",
  "dispatchEvent",
  "move",
  "wheel",
  "down",
  "up",
  "insertText",
  "setViewportSize",
  "scrollIntoViewIfNeeded",
]);
const webMatchers = new Set([
  "toBeAttached",
  "toBeChecked",
  "toBeDisabled",
  "toBeEditable",
  "toBeEmpty",
  "toBeEnabled",
  "toBeFocused",
  "toBeHidden",
  "toBeInViewport",
  "toBeVisible",
  "toContainClass",
  "toContainText",
  "toHaveAccessibleDescription",
  "toHaveAccessibleErrorMessage",
  "toHaveAccessibleName",
  "toHaveAttribute",
  "toHaveClass",
  "toHaveCount",
  "toHaveCSS",
  "toHaveId",
  "toHaveJSProperty",
  "toHaveRole",
  "toHaveScreenshot",
  "toHaveText",
  "toHaveTitle",
  "toHaveURL",
  "toHaveValue",
  "toHaveValues",
  "toMatchAriaSnapshot",
]);
const exclusions = new Set(["skip", "fixme", "fail", "only"]);
function member(node: ts.Node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
    return node.argumentExpression.text;
  return undefined;
}
function has(node: ts.Node, predicate: (node: ts.Node) => boolean): boolean {
  return (
    predicate(node) || ts.forEachChild(node, (child) => has(child, predicate) || undefined) === true
  );
}
function isUnconditionalThrow(fn: ts.Node | undefined) {
  if (!fn) return false;
  const block = ts.isBlock(fn)
    ? fn
    : (ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && ts.isBlock(fn.body)
      ? fn.body
      : undefined;
  return (
    !!block &&
    !!block.statements.length &&
    ts.isThrowStatement(block.statements.at(-1)!) &&
    !has(block, (n) => ts.isReturnStatement(n))
  );
}
function writeInBrowser(node: ts.Node) {
  return has(node, (n) => {
    if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment
    ) {
      return ts.isPropertyAccessExpression(n.left) || ts.isElementAccessExpression(n.left);
    }
    if (ts.isDeleteExpression(n)) return true;
    if (
      (ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) &&
      [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(n.operator) &&
      (ts.isPropertyAccessExpression(n.operand) || ts.isElementAccessExpression(n.operand))
    )
      return true;
    if (ts.isCallExpression(n))
      return /^(append|appendChild|prepend|remove|removeChild|replaceChildren|replaceWith|setAttribute|removeAttribute|insertAdjacentHTML|write|writeln|setProperty|removeProperty|createElement|dispatchEvent|click|submit)$/.test(
        member(n.expression) ?? ""
      );
    return false;
  });
}
function optionsFor(file: string, config?: string) {
  const path = config || ts.findConfigFile(dirname(file), ts.sys.fileExists);
  if (!path) return { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true };
  const result = ts.readConfigFile(path, ts.sys.readFile);
  if (result.error) throw Error("Could not read TypeScript configuration: " + basename(path));
  const { options } = ts.parseJsonConfigFileContent(
    result.config,
    ts.sys,
    dirname(path),
    undefined,
    path
  );
  return {
    ...options,
    allowJs: true,
    moduleResolution: options.moduleResolution ?? ts.ModuleResolutionKind.Bundler,
  };
}
function references(source: ts.SourceFile, node: ts.Node) {
  const prefix = source.text.slice(0, node.getStart()).split(/\r?\n/);
  const previous = prefix.at(-2)?.trim();
  if (previous?.startsWith("// Requirement: ")) {
    const values: unknown = JSON.parse(previous.slice(16));
    if (!Array.isArray(values) || !values.every((v) => typeof v === "string"))
      throw Error("invalid requirement list");
    return values as string[];
  }
  if (!previous?.startsWith("// Covers: ")) return [];
  const header = prefix.findLastIndex(
    (l) => l.trim() === "// Requirements" || l.trim().startsWith("// Requirements: ")
  );
  if (header < 0) throw Error("missing requirement list");
  const heading = prefix[header]!.trim();
  const labels: string[] = heading.startsWith("// Requirements: ")
    ? JSON.parse(heading.slice("// Requirements: ".length))
    : [];
  if (heading === "// Requirements")
    for (const line of prefix.slice(header + 1)) {
      const item = /^\s*\/\/ \[(\d+)\] (.+)$/.exec(line);
      if (!item) break;
      const value = JSON.parse(item[2]!);
      if (typeof value !== "string" || Number(item[1]) !== labels.length + 1)
        throw Error("invalid requirement");
      labels.push(value);
    }
  return previous
    .slice(11)
    .split(",")
    .map((n) => {
      const text = labels[Number(n.trim()) - 1];
      if (!text) throw Error("invalid reference");
      return text;
    });
}
export function projectTsconfig(config?: string) {
  const file = config
    ? resolve(config)
    : ["ts", "mts", "cts", "js", "mjs", "cjs"]
        .map((ext) => resolve("playwright.config." + ext))
        .find(existsSync);
  if (!file || !existsSync(file)) return;
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const configDir = dirname(file);
  const paths = new Set<string>();
  function visit(node: ts.Node) {
    if (
      ts.isPropertyAssignment(node) &&
      (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      node.name.text === "tsconfig"
    ) {
      if (!ts.isStringLiteralLike(node.initializer))
        throw Error("Dynamic tsconfig in Playwright config; pass --tsconfig explicitly");
      paths.add(resolve(configDir, node.initializer.text));
    }
    ts.forEachChild(node, visit);
  }
  visit(src);
  if (paths.size > 1) throw Error("Multiple TypeScript configurations; pass --tsconfig explicitly");
  return [...paths][0];
}
export function inspectSpec(spec: string, config?: string) {
  const sites: AssertionSite[] = [],
    actions: ActionSite[] = [],
    problems: string[] = [],
    notices: string[] = [];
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
    const expects = new Set(["expect"]),
      tests = new Set(["test", "it"]);
    const compiler = optionsFor(file, config);
    function inspectImport(from: string) {
      if (isBuiltin(from)) return;
      const resolved = ts.resolveModuleName(from, file, compiler, ts.sys).resolvedModule;
      let target = resolved?.resolvedFileName;
      if (!target)
        try {
          target = createRequire(file).resolve(from);
        } catch {
          // Both TypeScript and Node were unable to resolve the import.
        }
      if (!target) {
        problems.push(basename(file) + ": unresolved import " + from);
        return;
      }
      if (target.includes("/node_modules/") || !/\.[cm]?[jt]sx?$/.test(target)) return;
      if (/\.d\.[cm]?ts$/.test(target)) {
        const stem = target.replace(/\.d\.[cm]?ts$/, "");
        const implementation = [".mjs", ".cjs", ".js", ".ts"]
          .map((ext) => stem + ext)
          .find(existsSync);
        if (!implementation) {
          problems.push(basename(file) + ": unresolved runtime implementation for " + from);
          return;
        }
        target = implementation;
      }
      inspect(target);
    }
    for (const decl of source.statements) {
      if (!ts.isImportDeclaration(decl) && !ts.isExportDeclaration(decl)) continue;
      if (!decl.moduleSpecifier || !ts.isStringLiteral(decl.moduleSpecifier)) continue;
      if (
        (ts.isImportDeclaration(decl) && decl.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(decl) && decl.isTypeOnly)
      )
        continue;
      const from = decl.moduleSpecifier.text;
      const named = ts.isImportDeclaration(decl) ? decl.importClause?.namedBindings : undefined;
      if (named && ts.isNamedImports(named))
        for (const item of named.elements) {
          if ((item.propertyName ?? item.name).text === "expect") expects.add(item.name.text);
          if ((item.propertyName ?? item.name).text === "test") tests.add(item.name.text);
        }
      inspectImport(from);
    }
    function visit(node: ts.Node) {
      const start = source.getLineAndCharacterOfPosition(node.getStart()),
        end = source.getLineAndCharacterOfPosition(node.end);
      const site = () => ({
        file,
        line: start.line + 1,
        column: start.character + 1,
        endLine: end.line + 1,
        endColumn: end.character + 1,
        source: node.getText(),
      });
      const message = (why: string) =>
        relative(dirname(spec), file) + ":" + (start.line + 1) + " " + why;
      const issue = (why: string) => problems.push(message(why));
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
      ) {
        const fn = node.initializer.expression;
        if (
          ts.isPropertyAccessExpression(fn) &&
          fn.name.text === "configure" &&
          expects.has(fn.expression.getText())
        )
          expects.add(node.name.text);
      }
      if (ts.isBindingElement(node) && exclusions.has((node.propertyName ?? node.name).getText()))
        issue("excluded test modifier");
      const prop = member(node);
      if (prop && exclusions.has(prop)) issue("excluded or expected-failure test: " + prop);
      if (
        prop === "route" &&
        !(ts.isCallExpression(node.parent) && node.parent.expression === node)
      )
        issue("indirect route handler cannot be audited");
      if (ts.isCatchClause(node) && !isUnconditionalThrow(node.block))
        issue("catch may swallow errors");
      if (
        ts.isTryStatement(node) &&
        node.finallyBlock &&
        has(node.finallyBlock, ts.isReturnStatement)
      )
        issue("return in finally can suppress failure");
      if (ts.isCallExpression(node)) {
        const fn = node.expression,
          method = member(fn),
          last = node.arguments.at(-1);
        if (
          fn.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(fn) && fn.text === "require")
        ) {
          const argument = node.arguments[0];
          if (argument && ts.isStringLiteralLike(argument)) inspectImport(argument.text);
          else issue("unresolved dynamic import");
        }
        if (
          ((ts.isIdentifier(fn) && tests.has(fn.text)) ||
            (ts.isPropertyAccessExpression(fn) &&
              method === "step" &&
              tests.has(fn.expression.getText()))) &&
          last &&
          (ts.isArrowFunction(last) || ts.isFunctionExpression(last))
        ) {
          if (ts.isIdentifier(fn) && !mayAssert(last.body, expects))
            issue("test contains no expect or assertion helper");
          const finalStatement = ts.isBlock(last.body) ? last.body.statements.at(-1) : undefined;
          function early(n: ts.Node) {
            if (ts.isFunctionLike(n)) return;
            if (ts.isReturnStatement(n) && n !== finalStatement)
              issue("test contains an early return");
            ts.forEachChild(n, early);
          }
          early(last.body);
        }
        if (
          (method === "catch" && !isUnconditionalThrow(node.arguments[0])) ||
          (method === "then" &&
            node.arguments.length > 1 &&
            !isUnconditionalThrow(node.arguments[1]))
        )
          issue("promise rejection handler may swallow errors");
        if (method === "allSettled") issue("settled promises can hide assertion failures");
        if (
          method === "routeFromHAR" ||
          (method === "route" && (!node.arguments[1] || !isPassThrough(node.arguments[1])))
        )
          issue("route can replace an application response");
        if (method === "setContent") issue("setContent replaces the product DOM");
        if (method === "addInitScript" || method === "evaluate" || method === "evaluateAll") {
          const callback = node.arguments[0];
          if (method === "addInitScript")
            notices.push(message("addInitScript runs code in the application"));
          if (callback && writeInBrowser(callback)) issue(method + " writes browser state");
          else if (method === "addInitScript" && (!callback || !ts.isFunctionLike(callback)))
            issue("uninspected initialization script");
        }
        if (method && actionMethods.has(method)) actions.push({ ...site(), method });
        if (ts.isPropertyAccessExpression(fn)) {
          const negative =
            ts.isPropertyAccessExpression(fn.expression) && fn.expression.name.text === "not";
          const receiver = negative
            ? (fn.expression as ts.PropertyAccessExpression).expression
            : fn.expression;
          if (ts.isCallExpression(receiver)) {
            const callee = receiver.expression,
              root = ts.isPropertyAccessExpression(callee) ? callee.expression : callee;
            if (
              ts.isIdentifier(root) &&
              expects.has(root.text) &&
              (root === callee || ["soft", "poll"].includes(member(callee) ?? "")) &&
              method !== "toPass"
            ) {
              let parent: ts.Node | undefined = node.parent;
              while (parent && !ts.isFunctionLike(parent)) {
                if (
                  ts.isIfStatement(parent) ||
                  ts.isConditionalExpression(parent) ||
                  (ts.isBinaryExpression(parent) &&
                    [
                      ts.SyntaxKind.AmpersandAmpersandToken,
                      ts.SyntaxKind.BarBarToken,
                      ts.SyntaxKind.QuestionQuestionToken,
                    ].includes(parent.operatorToken.kind))
                ) {
                  issue("assertion depends on conditional control flow");
                  break;
                }
                parent = parent.parent;
              }
              const text = node.getText(),
                offset = node.getStart(),
                after = text.slice(receiver.end - offset);
              let requirements: string[] = [];
              try {
                requirements = references(source, node);
              } catch {
                issue("invalid requirement annotation");
              }
              if (
                ts.isExpressionStatement(node.parent) &&
                (webMatchers.has(method ?? "") || member(callee) === "poll")
              )
                issue("async assertion is not awaited or returned");
              sites.push({
                ...site(),
                requirements,
                matcher: fn.name.text,
                before: text.slice(0, receiver.getStart() - offset),
                call: callee.getText(),
                after,
                inverse: negative ? after.replace(/^\.not\b/, "") : ".not" + after,
                poll: member(callee) === "poll",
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
  return { sites, actions, problems, notices, files: [...seen] };
}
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
  return ts.forEachChild(node, (c) => mayAssert(c, expects) || undefined) === true;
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
