// Design rules for the signed-in app (DESIGN.md): class names and values
// that bypass the tokens. They read class lists (`className`, `cn`, `cva`,
// `clsx`, `twMerge`) and every other string that isn't copy, so a class map
// such as `const TONE = { danger: "text-red-500" }` is caught too.

import { CLASS_CALLEES, enclosingAttr, enclosingCallee, isUiText, textOf } from "./ast.mjs";

/** Splits outside brackets and parentheses; a "/" splits once. */
function splitTopLevel(token, separator) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < token.length; i += 1) {
    const c = token[i];
    if (c === "[" || c === "(") depth += 1;
    else if (c === "]" || c === ")") depth -= 1;
    else if (c === separator && depth === 0) {
      parts.push(token.slice(start, i));
      start = i + 1;
      if (separator === "/") break;
    }
  }
  parts.push(token.slice(start));
  return parts;
}

/**
 * "md:hover:bg-bg-muted/50!" → variants ["md", "hover"], utility
 * "bg-bg-muted" (no "!", no opacity or line-height modifier).
 */
export function parseClass(token) {
  const parts = splitTopLevel(token, ":");
  const utility = parts.pop().replace(/^!|!$/g, "");
  return { variants: parts, utility: splitTopLevel(utility, "/")[0] };
}

const COLOUR_PREFIX =
  "(?:bg|text|border(?:-[xytrbse])?|divide|ring|ring-offset|outline|fill|stroke|from|via|to|placeholder|caret|accent|decoration|shadow|inset-shadow|inset-ring)";

const PALETTE = new RegExp(
  `^${COLOUR_PREFIX}-(?:black|white|(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-(?:50|[1-9]00|950))$`
);
const COLOUR_VALUE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?|oklch|oklab|lab|lch|hwb)\(/;

/** The v1 names, which only the public pages define (`[data-public]` in `app/globals.css`). */
const OLD_TOKENS =
  "bg|bg-subtle|bg-muted|bg-elevated|bg-inverse|fg-body|fg-4|fg-inverse|border|border-strong|border-muted|focus-ring|success-bg|danger-bg|warning-bg|info-bg|agent-dim|agent-faint";
const OLD_TOKEN_CLASS = new RegExp(`^${COLOUR_PREFIX}-(?:${OLD_TOKENS})$`);
const OLD_TOKEN_VAR = new RegExp(`var\\(--(?:${OLD_TOKENS})\\)`);

const SUCCESS_CLASS = new RegExp(`^${COLOUR_PREFIX}-success(?:-soft|-border)?$`);

/** Attributes whose string value is a colour. */
const COLOUR_ATTRS = new Set([
  "fill",
  "stroke",
  "color",
  "stopColor",
  "floodColor",
  "lightingColor",
]);

/** Lowercase tokens, at least one with a "-" or ":": "text-2xl font-semibold". */
function looksLikeClassList(text) {
  const tokens = text.trim().split(/\s+/);
  return (
    tokens.every((token) => /^[!\-a-z0-9[\]&_:/.%#()=*'",>+~@]+$/.test(token)) &&
    tokens.some((token) => /[-:]/.test(token))
  );
}

/** Class lists and every string that isn't copy or a module name. */
function designVisitor(check) {
  const visit = (node) => {
    const text = textOf(node);
    if (!text || !text.trim()) return;
    const attr = enclosingAttr(node);
    const callee = enclosingCallee(node);
    const inClassList = attr === "className" || (callee && CLASS_CALLEES.has(callee));
    if (!inClassList) {
      const p = node.parent;
      if (
        p.type === "ImportDeclaration" ||
        p.type === "ExportNamedDeclaration" ||
        p.type === "ExportAllDeclaration" ||
        p.type === "ImportExpression" ||
        p.type === "TSLiteralType" ||
        (p.type === "ExpressionStatement" && p.directive)
      ) {
        return;
      }
      // A copy key can still hold classes: `{ title: "text-2xl" }`.
      if (isUiText(node) && !looksLikeClassList(text)) return;
    }
    check(node, text, { attr, inClassList });
  };
  return { Literal: visit, TemplateElement: visit };
}

/** A rule that reports class tokens `test` accepts. */
function classRule({ description, message, test }) {
  return {
    meta: {
      type: "suggestion",
      docs: { description },
      messages: { banned: message },
      schema: [],
    },
    create(context) {
      return designVisitor((node, text) => {
        const tokens = text.split(/\s+/).filter(Boolean);
        const found = tokens.find((token) => test(parseClass(token), token));
        if (found) {
          context.report({ node, messageId: "banned", data: { token: found } });
        }
      });
    },
  };
}

const noCaseClass = classRule({
  description: "Disallow uppercase and letter-spaced labels",
  message:
    '"{{token}}": no uppercase and no letter-spaced labels. Write the words in sentence case (DESIGN.md › Type).',
  test: ({ utility }) =>
    utility === "uppercase" ||
    /^tracking-(?:wide|wider|widest)$/.test(utility) ||
    /^tracking-\[\d*\.?\d+(?:em|px|rem)\]$/.test(utility),
});

const typeScale = classRule({
  description: "Allow only the named type steps",
  message:
    '"{{token}}" is outside the type scale. Use text-micro, text-caption, text-small, text-body, text-prose, text-title-s, text-title, text-display or text-large-title, and on a phone text-phone-count, text-phone-meta, text-phone-body, text-phone-action or text-phone-prose (DESIGN.md › Type).',
  test: ({ utility }) =>
    /^text-(?:xs|sm|base|lg|xl|[2-9]xl)$/.test(utility) ||
    /^text-\[(?:length:)?\d*\.?\d+(?:px|rem|em)\]$/.test(utility),
});

const noRawColour = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow colours that aren't tokens" },
    messages: {
      banned:
        '"{{token}}" is a colour outside the tokens. Use a token class such as text-fg-3 or bg-surface-2 (DESIGN.md › Tokens).',
    },
    schema: [],
  },
  create(context) {
    return designVisitor((node, text, { attr }) => {
      if (attr === "style" || COLOUR_ATTRS.has(attr)) {
        const match = COLOUR_VALUE.exec(text);
        if (match) {
          context.report({
            node,
            messageId: "banned",
            data: { token: match[0] },
          });
        }
        return;
      }
      const found = text.split(/\s+/).find((token) => {
        const { utility } = parseClass(token);
        return PALETTE.test(utility) || (utility.includes("[") && COLOUR_VALUE.test(utility));
      });
      if (found) {
        context.report({ node, messageId: "banned", data: { token: found } });
      }
    });
  },
};

const noMotionClass = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow spinners, pulses and smooth scrolling" },
    messages: {
      banned:
        '"{{token}}": nothing spins, pulses or scrolls smoothly. Show busy as a label ("Stopping…") and live as a static dot (DESIGN.md › Motion).',
    },
    schema: [],
  },
  create(context) {
    return {
      ...designVisitor((node, text) => {
        const found = text
          .split(/\s+/)
          .find((token) =>
            /^(?:animate-(?:spin|pulse|ping|bounce)|scroll-smooth)$/.test(parseClass(token).utility)
          );
        if (found) {
          context.report({ node, messageId: "banned", data: { token: found } });
        }
      }),
      Property(node) {
        const key = node.key.type === "Identifier" ? node.key.name : node.key.value;
        if (key === "behavior" && node.value.type === "Literal" && node.value.value === "smooth") {
          context.report({
            node: node.value,
            messageId: "banned",
            data: { token: 'behavior: "smooth"' },
          });
        }
      },
    };
  },
};

const noOldToken = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow the v1 token names outside public pages" },
    messages: {
      banned:
        '"{{token}}" is a v1 token, defined only on public pages. Use the v2 name: bg-surface-1/2/3, border-hairline, text-fg-2/3 (#668 UX-04).',
    },
    schema: [],
  },
  create(context) {
    return designVisitor((node, text) => {
      const found =
        text.split(/\s+/).find((token) => OLD_TOKEN_CLASS.test(parseClass(token).utility)) ??
        OLD_TOKEN_VAR.exec(text)?.[0];
      if (found) {
        context.report({ node, messageId: "banned", data: { token: found } });
      }
    });
  },
};

const noDarkVariant = classRule({
  description: "Disallow the dark: variant",
  message:
    '"{{token}}": both themes come from the tokens, so a class never names one (DESIGN.md › Tokens).',
  test: ({ variants }) => variants.includes("dark"),
});

// Success icons: investigation Done / Fix merged, QA Passed. Inconclusive is neutral.
// Keep the same Dot / StatusPill ownership; QA adds no class exemption.
const noSuccessColour = classRule({
  description: "Disallow the success colour outside the kit's dot and status pill",
  message:
    '"{{token}}": green is drawn only by the kit\'s Dot and StatusPill, for the heartbeat and a run that ended well (DESIGN.md › Principles). Use a neutral icon and word.',
  test: ({ utility }) => SUCCESS_CLASS.test(utility),
});

const plugin = {
  meta: { name: "corvo-design" },
  rules: {
    "no-case-class": noCaseClass,
    "type-scale": typeScale,
    "no-raw-colour": noRawColour,
    "no-motion-class": noMotionClass,
    "no-old-token": noOldToken,
    "no-dark-variant": noDarkVariant,
    "no-success-colour": noSuccessColour,
  },
};

export default plugin;
