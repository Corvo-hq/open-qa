const METHODS = new Set(["mock", "doMock"]);
const DEFAULT_PREFIXES = ["./", "../", "@/"];

function specifierOf(node) {
  if (!node) return null;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0].value.cooked;
  }
  if (node.type === "ImportExpression") return specifierOf(node.source);
  return null;
}

export default {
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow vi.mock and vi.doMock of the workspace's own modules; mock a package or pass a fake through a port",
    },
    schema: [
      {
        type: "object",
        properties: { internalPrefixes: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
    messages: {
      internal:
        "Do not vi.{{method}} '{{specifier}}', a module of this workspace. Mock a package, or pass a fake to the code through the port it takes.",
    },
  },
  create(context) {
    const prefixes = context.options[0]?.internalPrefixes ?? DEFAULT_PREFIXES;
    const isInternal = (specifier) =>
      specifier === "." || specifier === ".." || prefixes.some((p) => specifier.startsWith(p));

    return {
      CallExpression(node) {
        const { callee } = node;
        if (callee.type !== "MemberExpression" || callee.computed) return;
        if (callee.object.type !== "Identifier") return;
        if (callee.object.name !== "vi" && callee.object.name !== "vitest") return;
        if (callee.property.type !== "Identifier" || !METHODS.has(callee.property.name)) return;

        const specifier = specifierOf(node.arguments[0]);
        if (specifier === null || !isInternal(specifier)) return;
        context.report({
          node: node.arguments[0],
          messageId: "internal",
          data: { method: callee.property.name, specifier },
        });
      },
    };
  },
};
