import ts from "typescript";
import type { FlowSpec } from "@corvo/qa-engine";
import type { FieldPath } from "./flow-source";

export interface LintWarning {
  path: FieldPath;
  rule: string;
  message: string;
}

const operationDetail =
  /\b(?:css\s+selector|querySelector|nth-child|nth-of-type)\b|(?:^|[\s`'"])#[a-zA-Z][\w-]*(?=$|[\s`'".,;])|(?:\b(?:class|selector)\s+[`'"]?|`)\.[a-zA-Z_][\w-]*|[a-zA-Z][\w-]*\[[a-zA-Z_][\w-]*\s*(?:[~|^$*]?=|\])|(?:[.#][a-zA-Z_][\w-]*|\b(?:div|button|input|span|a|form|ul|li|section|main))\s*>\s*[\w.#-]+|\b[\w.-]+>[\w.#-]+|第\s*[一二三四五六七八九十百\d]+\s*個?\s*按鈕|\b(?:first|second|third|fourth|fifth|\d+(?:st|nd|rd|th))\s+button\b/i;
// Restrict suggestions to a single fixed comparison; prose about meaning still needs a judge.
const deterministicJudge =
  /^(?:(?:the\s+)?(?:url|address)\s+(?:is|equals|matches)\s+\S+|(?:網址|URL)\s*(?:是|等於|符合)\s*\S+|(?:the\s+)?(?:page|screen)\s+(?:contains|shows|displays)\s+(?:the\s+)?(?:fixed\s+)?text\s+["'「][^"'」]+["'」]|(?:畫面|頁面)\s*(?:顯示|包含)\s*(?:固定)?文字\s*[「"'][^」"']+[」"'])\s*[.!。]?$/i;

function hasProgramCheck(source: string): boolean {
  const ast = ts.createSourceFile(
    "flow.ts",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  );
  let found = false;
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      if (node.expression.name.text === "do") found = true;
      let target: ts.Expression = node.expression.expression;
      while (ts.isPropertyAccessExpression(target)) {
        if (target.name.text === "expect") found = true;
        target = target.expression;
      }
      if (ts.isIdentifier(target) && target.text === "expect") found = true;
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  return found;
}

export function lintFlow(flow: FlowSpec, programSource = flow.run?.toString()): LintWarning[] {
  const warnings: LintWarning[] = [];
  const warn = (path: FieldPath, rule: string, message: string) => {
    warnings.push({ path, rule, message });
  };
  if (Array.from(flow.story.trim()).length < 20)
    warn(
      ["story"],
      "story-length",
      "Write at least 20 characters describing who wants what and why."
    );
  flow.steps.forEach((step, index) => {
    const instructions =
      typeof step.do === "string"
        ? [[[], step.do] as const]
        : Object.entries(step.do ?? {}).map(([actor, text]) => [[actor], text] as const);
    for (const [suffix, text] of instructions) {
      // A named chat channel is a user destination rather than an element id.
      const instruction = text.replace(/\b(?:to|in|channel)\s+#[\w-]+/gi, "channel");
      if (operationDetail.test(instruction))
        warn(
          ["steps", index, "do", ...suffix],
          "step-intent",
          "Describe the intent instead of CSS selectors, element ids or numbered buttons."
        );
    }
    if (step.judge && deterministicJudge.test(step.judge.trim()))
      warn(
        ["steps", index, "judge"],
        "prefer-expect",
        "Use web.url or web.visible expect for a fixed URL or text comparison."
      );
  });
  if (!flow.expect_always?.length && !flow.steps.some((step) => step.expect?.length)) {
    if (flow.run) {
      if (!hasProgramCheck(programSource ?? ""))
        warn(
          ["run"],
          "require-expect",
          "Add at least one expect or actor.do call to the program flow."
        );
    } else warn(["steps"], "require-expect", "Add at least one deterministic expect to the flow.");
  }
  if (flow.tier === "T1" && !flow.budget?.actions && !flow.budget?.minutes)
    warn(["budget"], "smoke-budget", "Set an actions or minutes budget for a T1 smoke flow.");
  return warnings;
}
