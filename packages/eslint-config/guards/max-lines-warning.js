// Counts lines the way core max-lines does with skipBlankLines and skipComments, so the
// warning and the max-lines error measure the same file size.
function isComment(token) {
  return token && (token.type === "Block" || token.type === "Line");
}

function commentOnlyLines(sourceCode, comment) {
  let start = comment.loc.start.line;
  let end = comment.loc.end.line;
  let token = comment;
  do token = sourceCode.getTokenBefore(token, { includeComments: true });
  while (isComment(token));
  if (token && token.loc.end.line === comment.loc.start.line) start += 1;
  token = comment;
  do token = sourceCode.getTokenAfter(token, { includeComments: true });
  while (isComment(token));
  if (token && token.loc.start.line === comment.loc.end.line) end -= 1;
  const lines = [];
  for (let line = start; line <= end; line++) lines.push(line);
  return lines;
}

export function codeLines(sourceCode) {
  const lines = sourceCode.lines.map((text, i) => ({ number: i + 1, text }));
  if (lines.length > 1 && lines.at(-1).text === "") lines.pop();
  const comments = new Set(
    sourceCode.getAllComments().flatMap((comment) => commentOnlyLines(sourceCode, comment))
  );
  return lines.filter((line) => line.text.trim() !== "" && !comments.has(line.number));
}

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Warn before a file reaches the max-lines error",
    },
    schema: [
      {
        type: "object",
        properties: { max: { type: "integer", minimum: 1 } },
        additionalProperties: false,
      },
    ],
    messages: {
      exceed:
        "File has {{actual}} lines of code, over {{max}}. Split it by responsibility before max-lines fails.",
    },
  },
  create(context) {
    const max = context.options[0]?.max ?? 500;
    return {
      "Program:exit"() {
        const lines = codeLines(context.sourceCode);
        if (lines.length <= max) return;
        context.report({
          loc: { line: lines[max].number, column: 0 },
          messageId: "exceed",
          data: { actual: lines.length, max },
        });
      },
    };
  },
};
