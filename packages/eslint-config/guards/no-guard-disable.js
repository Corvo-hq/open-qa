// Same split as ESLint's own directive parser: the justification follows " -- ".
const DIRECTIVE = /^(eslint-disable(?:-next-line|-line)?|eslint)(?:\s|$)/u;

function parse(comment) {
  const [body] = comment.value.trim().split(/\s-{2,}\s/u);
  const match = DIRECTIVE.exec(body);
  if (!match) return null;
  const rest = body.slice(match[0].length).trim();
  if (match[1] === "eslint") {
    const names = [...rest.matchAll(/(?:^|,)\s*["']?([^"':,\s]+)["']?\s*:/gu)].map((m) => m[1]);
    return { kind: "config", names };
  }
  const names = rest
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  return { kind: "disable", names };
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow eslint-disable comments and inline config that turn off the architecture guard rules",
    },
    schema: [
      {
        type: "object",
        properties: { rules: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      named:
        "'{{rule}}' may not be turned off in a comment. Fix the code instead; violations from before the rule are kept in eslint-suppressions.json.",
      blanket:
        "An eslint-disable without rule names also turns off the guard rules. Name the rules it is for.",
    },
  },
  create(context) {
    const guarded = new Set([...(context.options[0]?.rules ?? []), context.id]);
    const { sourceCode } = context;

    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          const directive = parse(comment);
          if (!directive) continue;
          // Column -1 sits before every directive on the line, so neither this comment
          // nor an eslint-disable-line or -next-line can switch the report off.
          const loc = { start: { line: comment.loc.start.line, column: -1 }, end: comment.loc.end };
          if (directive.kind === "disable" && directive.names.length === 0) {
            context.report({ loc, messageId: "blanket" });
            continue;
          }
          for (const rule of directive.names) {
            if (guarded.has(rule)) context.report({ loc, messageId: "named", data: { rule } });
          }
        }
      },
    };
  },
};
