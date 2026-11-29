import { codeLines } from "./max-lines-warning.js";

// One problem for each started `step` lines past `max`. A file that was already too long
// keeps that count in eslint-suppressions.json, so it fails again once it grows into its
// next step; core max-lines reports one problem whatever the size, so it could not.
export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Fail a file over a number of lines of code, and an over-long file that grows",
    },
    schema: [
      {
        type: "object",
        properties: {
          max: { type: "integer", minimum: 1 },
          step: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
    ],
    messages: {
      exceed:
        "File has {{actual}} lines of code, over {{max}}. Split it by responsibility; a file already over may not grow into another {{step}} lines.",
    },
  },
  create(context) {
    const max = context.options[0]?.max ?? 1000;
    const step = context.options[0]?.step ?? 100;
    return {
      "Program:exit"() {
        const lines = codeLines(context.sourceCode);
        for (let at = max; at < lines.length; at += step) {
          context.report({
            loc: { line: lines[at].number, column: 0 },
            messageId: "exceed",
            data: { actual: lines.length, max, step },
          });
        }
      },
    };
  },
};
