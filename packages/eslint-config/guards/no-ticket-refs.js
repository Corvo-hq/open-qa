// A hash and two or more digits is one of this repository's issues; one digit is a step or
// attempt, and a reference qualified with owner/repo, or a URL, names another project. The
// process codes are the shapes this repository has used: K and H with a hyphen or two or
// more digits, F, KL and UX with a hyphen, and Q with a dotted number. A letter and one
// digit, or H and three, is too often a heading, a key, a quarter or a codec.
const PATTERNS = [
  /(?<![\w&/#])#\d{2,}\b/g,
  /\bK-?\d{2,}\b/g,
  /\bH(?:-\d+|\d{2})\b/g,
  /\b(?:F|KL|UX)-\d+\b/g,
  /\bQ\d+\.\d+\b/g,
];

export default {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow issue numbers and process codes in comments",
    },
    schema: [],
    messages: {
      code: "Comments may not carry ticket or process codes ('{{code}}'). Say the reason in words; the tracker keeps the history.",
    },
  },
  create(context) {
    const { sourceCode } = context;
    return {
      Program() {
        for (const comment of sourceCode.getAllComments()) {
          if (comment.type !== "Line" && comment.type !== "Block") continue;
          const start = comment.range[0] + 2;
          for (const pattern of PATTERNS) {
            for (const match of comment.value.matchAll(pattern)) {
              const from = start + match.index;
              context.report({
                loc: {
                  start: sourceCode.getLocFromIndex(from),
                  end: sourceCode.getLocFromIndex(from + match[0].length),
                },
                messageId: "code",
                data: { code: match[0] },
              });
            }
          }
        }
      },
    };
  },
};
