// Copy rules for the signed-in app (DESIGN.md › Copy). They read string
// literals, template text and JSX text; comments are not AST nodes, so
// a dash in a comment never fires. Text inside <code>, <kbd>, <pre> and Kbd
// is a literal value, not copy, and is skipped.

import {
  CLASS_CALLEES,
  COPY_ATTRS,
  calleeName,
  copyVisitor,
  elementName,
  enclosingAttr,
  enclosingCallee,
  enclosingTag,
  insideJsx,
  textOf,
  uiTextVisitor,
} from "./ast.mjs";

const noDash = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow em dashes, and en dashes used as dashes, in UI copy",
    },
    messages: {
      em: "Em dash in UI copy. Use a period or a comma (DESIGN.md › Copy).",
      en: "En dash used as a dash. Use a period or a comma (DESIGN.md › Copy).",
    },
    schema: [],
  },
  create(context) {
    return copyVisitor((node, text) => {
      if (text.includes("—")) context.report({ node, messageId: "em" });
      else if (/\s–\s/.test(text)) context.report({ node, messageId: "en" });
    });
  },
};

const noThreeDots = {
  meta: {
    type: "suggestion",
    docs: { description: 'Disallow "..." in UI copy' },
    messages: {
      dots: '"..." in UI copy. Use "…", and only for progress or a menu item that opens a dialog (DESIGN.md › Copy).',
    },
    schema: [],
  },
  create(context) {
    return copyVisitor((node, text) => {
      if (text.includes("...")) context.report({ node, messageId: "dots" });
    });
  },
};

/** The abbreviations DESIGN.md › Copy › Banned allows in capitals. */
export const CAPS_ALLOWED = [
  "AWS",
  "ARN",
  "PR",
  "CI",
  "ID",
  "URL",
  "MCP",
  "IAM",
  "DNS",
  "API",
  "ERROR",
  "WARNING",
  "CRITICAL",
  "P0",
  "GKE",
  "DM",
  "UTC",
  "CLI",
  "JSON",
  "HTTP",
  "CSS",
  "WCAG",
  "HTTPS",
  "SSE",
  "IP",
  "SDK",
  "QR",
  "POST",
  "HMAC",
];

const noAllCapsText = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow ALL-CAPS words in UI copy outside an allowlist",
    },
    messages: {
      caps: 'ALL-CAPS text "{{words}}". Write it in sentence case (DESIGN.md › Copy).',
    },
    schema: [
      {
        type: "object",
        properties: { allow: { type: "array", items: { type: "string" } } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const allow = new Set([...CAPS_ALLOWED, ...(context.options[0]?.allow ?? [])]);
    const allowed = (word) => allow.has(word) || allow.has(word.replace(/s$/, ""));
    return copyVisitor((node, text) => {
      // JSX text, copy attributes, strings inside JSX, and `label:` values,
      // which is how most status maps carry their words.
      const attr = enclosingAttr(node);
      const isLabel =
        node.parent?.type === "Property" &&
        node.parent.value === node &&
        node.parent.key?.name === "label";
      const relevant =
        node.type === "JSXText" ||
        (attr && COPY_ATTRS.has(attr)) ||
        (!attr && insideJsx(node)) ||
        isLabel;
      if (!relevant) return;
      const words = (text.match(/\b[A-Z][A-Z0-9]+s?\b/g) ?? []).filter((word) => !allowed(word));
      if (words.length) {
        context.report({
          node,
          messageId: "caps",
          data: { words: words.join(" ") },
        });
      }
    });
  },
};

/** Names that keep their capitals inside a sentence-case label. */
export const PROPER_NOUNS = [
  "Corvo",
  "GitHub App",
  "GitHub",
  "Google Cloud",
  "Cloud Shell",
  "Cloud Logging",
  "Cloud Run",
  "Cloud Monitoring",
  "Cloud Trace User",
  "Cloud Trace",
  "Console",
  "Token Creator",
  "Compute Engine",
  "Log Router",
  "Secret Manager",
  "Google",
  "Telegram",
  "Discord",
  "Grafana Cloud",
  "Grafana",
  "Notion",
  "Linear",
  "Sentry",
  "Slack",
  "Anthropic",
  "OpenAI",
  "Azure OpenAI",
  "Azure",
  "AWS Bedrock",
  "AWS Marketplace",
  "AWS",
  "Bedrock",
  "External ID",
  "Role ARN",
  "Mastra Platform",
  "Mastra",
  // The GitHub App named again in the same line: "every repo the App reaches".
  "App",
  "Markdown",
  "English",
  "OAuth",
  "Inbox",
  // The Inbox's first section, named inside a sentence: "In Needs you since …".
  "Needs you",
  // The setup guide's example investigation (UX-19): "Same cause as Oct 9."
  "Stripe",
  "Oct",
  "Investigations",
  "Reports",
  "Integrations",
  "Settings",
  "Memory",
  "Members",
  "Permissions",
  "Instructions",
  "Details",
  "Admin",
  "Editor",
  "Viewer",
  "I",
  ...CAPS_ALLOWED,
];

const LABEL_TAGS = [
  "Button",
  "button",
  "DialogClose",
  "DialogTitle",
  "DropdownMenuItem",
  "DropdownMenuRadioItem",
  "DropdownMenuCheckboxItem",
  "DropdownMenuSubTrigger",
  "TabsTrigger",
  "SelectItem",
];

/** Components whose label arrives as a prop rather than as children. */
const LABEL_PROPS = { IconButton: "label", PageHeader: "title" };

const noTitleCaseLabel = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow title case in button and menu labels" },
    messages: {
      title:
        'Title case in a control label ("{{text}}"). Labels are sentence case: "Save changes", not "Save Changes" (DESIGN.md › Copy › Voice).',
    },
    schema: [
      {
        type: "object",
        properties: {
          properNouns: { type: "array", items: { type: "string" } },
          tags: { type: "array", items: { type: "string" } },
          // Every string in the file is a label (web's copy files).
          allStrings: { type: "boolean" },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const options = context.options[0] ?? {};
    const nouns = [...PROPER_NOUNS, ...(options.properNouns ?? [])]
      .sort((a, b) => b.length - a.length)
      .map((noun) => noun.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const nounPattern = new RegExp(
      `(?<![A-Za-z])(?:${nouns.join("|")})(?:s|'s|’s)?(?![A-Za-z])`,
      "g"
    );
    const tags = new Set([...LABEL_TAGS, ...(options.tags ?? [])]);
    const check = (node, text) => {
      const plain = text.replace(/\s+/g, " ").replace(nounPattern, "\u0000");
      // Each segment after ". " or ": " may start with a capital.
      const titleCase = plain.split(/[.?!:](?=\s)/).some((segment) =>
        segment
          .trim()
          .split(" ")
          .filter((word) => /^[A-Za-z\u0000]/.test(word))
          .slice(1)
          .some((word) => /^[A-Z][a-z]/.test(word))
      );
      if (titleCase) {
        context.report({
          node,
          messageId: "title",
          data: { text: text.trim().slice(0, 40) },
        });
      }
    };
    if (options.allStrings) {
      return copyVisitor(check);
    }
    return {
      JSXText(node) {
        if (!node.value.trim()) return;
        if (tags.has(enclosingTag(node))) check(node, node.value);
      },
      "JSXExpressionContainer Literal"(node) {
        if (typeof node.value !== "string" || enclosingAttr(node)) return;
        if (tags.has(enclosingTag(node))) check(node, node.value);
      },
      "JSXAttribute > Literal"(node) {
        if (typeof node.value !== "string") return;
        const attr = node.parent.name.name;
        const tag = elementName(node.parent.parent);
        if ((attr === "aria-label" && tags.has(tag)) || LABEL_PROPS[tag] === attr) {
          check(node, node.value);
        }
      },
    };
  },
};

/**
 * Corvo is the one actor, and the copy doesn't apologise or plead
 * (DESIGN.md › Copy › Banned).
 */
export const BANNED_PHRASES = [
  "we",
  "our",
  "us",
  "the agent",
  "your agent",
  "an agent",
  "Agent tools",
  "Welcome back",
  "Let's",
  "Oops",
  "Uh-oh",
  "Sorry",
  "Please",
  "Something went wrong",
  "Refresh the page",
  "click here",
  "in order to",
];

function phrasePattern(phrase) {
  const body = phrase
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/'/g, "['’]")
    .replace(/ /g, "\\s+");
  // "us" is a word only between spaces or before sentence punctuation, so
  // "status" and "us-central1" pass.
  if (phrase === "us") return /(?<=^|\s)us(?=$|\s|[.,;:!?])/i;
  return new RegExp(`(?<![\\p{L}\\p{N}_-])${body}(?![\\p{L}\\p{N}_-])`, "iu");
}

const noBannedWords = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow the words DESIGN.md bans from UI copy" },
    messages: {
      banned:
        '"{{phrase}}" in UI copy. Corvo is the one actor; no "we", "the agent", apologies or "please" (DESIGN.md › Copy).',
    },
    schema: [],
  },
  create(context) {
    const patterns = BANNED_PHRASES.map((phrase) => [phrase, phrasePattern(phrase)]);
    return uiTextVisitor((node, text) => {
      const found = patterns.find(([, pattern]) => pattern.test(text));
      if (found) {
        context.report({
          node,
          messageId: "banned",
          data: { phrase: found[0] },
        });
      }
    });
  },
};

const noExclamation = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow exclamation marks in UI copy" },
    messages: {
      bang: "Exclamation mark in UI copy. State what happened, calmly (DESIGN.md › Copy).",
    },
    schema: [],
  },
  create(context) {
    return uiTextVisitor((node, text) => {
      if (text.includes("!")) context.report({ node, messageId: "bang" });
    });
  },
};

const noToastError = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow error toasts" },
    messages: {
      toast:
        "Errors don't go in a toast. Put an InlineError beside what failed (DESIGN.md › Copy › Errors and empty states).",
    },
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        if (calleeName(node) === "toast.error") {
          context.report({ node, messageId: "toast" });
        }
      },
    };
  },
};

const noBannedClass = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow class names the design dropped" },
    messages: {
      banned: 'The "{{name}}" class is gone (DESIGN.md › Copy › Headers): {{why}}',
    },
    schema: [
      {
        type: "object",
        properties: {
          classes: { type: "object", additionalProperties: { type: "string" } },
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const banned = context.options[0]?.classes ?? {
      eyebrow: "no eyebrow labels above titles.",
    };
    const visit = (node) => {
      const text = textOf(node);
      if (!text) return;
      const callee = enclosingCallee(node);
      if (enclosingAttr(node) !== "className" && !(callee && CLASS_CALLEES.has(callee))) {
        return;
      }
      for (const token of text.split(/\s+/)) {
        const name = token.replace(/^.*:/, "");
        if (Object.hasOwn(banned, name)) {
          context.report({
            node,
            messageId: "banned",
            data: { name, why: banned[name] },
          });
        }
      }
    };
    return { Literal: visit, TemplateElement: visit };
  },
};

const DOT = /[·•∙⋅‧]/;
/** A bar or slash with a space on one side and a space or the end on the other. */
const SPACED_BAR = /(?:^|\s)[|/]\s|\s[|/](?:\s|$)/g;
/** A bar or slash as the whole of a JSX child: `<span>/</span>`, `{"|"}`. */
const LONE_BAR = /^\s*[|/]\s*$/;

/** The JSX child a string is, through `cond && "…"` and `a ? "…" : "…"`. */
function jsxChildOf(node) {
  if (node.type === "JSXText") return node;
  let value = node.type === "TemplateElement" ? node.parent : node;
  while (
    value.parent?.type === "ConditionalExpression" ||
    value.parent?.type === "LogicalExpression"
  ) {
    value = value.parent;
  }
  const container = value.parent;
  return container?.type === "JSXExpressionContainer" &&
    (container.parent?.type === "JSXElement" || container.parent?.type === "JSXFragment")
    ? container
    : null;
}

/** An interpolated expression that may be a number: anything but a string written in place. */
function mayBeNumber(expression) {
  if (!expression || expression.type === "JSXEmptyExpression") return false;
  if (expression.type === "Literal") return typeof expression.value === "number";
  return expression.type !== "TemplateLiteral" || expression.expressions.length > 0;
}

/** Whether a value that may be a number sits right before (or after) this text. */
function valueBeside(node, after) {
  if (node.type === "TemplateElement") {
    const at = node.parent.quasis.indexOf(node);
    const inside = after ? !node.tail : at > 0;
    if (inside) return mayBeNumber(node.parent.expressions[after ? at : at - 1]);
  }
  const child = jsxChildOf(node);
  if (!child) return false;
  const siblings = child.parent.children;
  const next = siblings[siblings.indexOf(child) + (after ? 1 : -1)];
  return next?.type === "JSXExpressionContainer" && mayBeNumber(next.expression);
}

/**
 * A slash between two numbers is a count against its limit, "1,240 / 8,192"
 * or `${n} / ${max}`, and stays (DESIGN.md › Copy › Metadata and separators).
 * A value written in `{}` counts as a number unless it is a string literal.
 */
function isCountSlash(text, at, node) {
  const before = text.slice(0, at).trimEnd();
  const after = text.slice(at + 1).trimStart();
  const numberBefore = before ? /(?:^|\s)\d[\d,.]*$/.test(before) : valueBeside(node, false);
  const numberAfter = after ? /^\d[\d,.]*(?:\s|$)/.test(after) : valueBeside(node, true);
  return numberBefore && numberAfter;
}

/** Whether the text holds facts apart with a dot, bullet, bar or slash. */
function hasSeparator(node, text) {
  if (DOT.test(text)) return true;
  // In JSX text a bar is never code: "acme|repo".
  if (node.type === "JSXText" && text.includes("|")) return true;
  const bars = [...text.matchAll(SPACED_BAR)].map((match) => match.index + match[0].search(/[|/]/));
  if (jsxChildOf(node) && LONE_BAR.test(text)) bars.push(text.search(/[|/]/));
  return bars.some((at) => text[at] === "|" || !isCountSlash(text, at, node));
}

/** Inside the page's `metadata` or `generateMetadata` export: the browser tab, not the screen. */
function insideMetadata(node) {
  for (let p = node.parent; p; p = p.parent) {
    const declaration =
      p.type === "VariableDeclarator" ? p.parent : p.type === "FunctionDeclaration" ? p : null;
    if (
      declaration?.parent?.type === "ExportNamedDeclaration" &&
      p.id?.type === "Identifier" &&
      (p.id.name === "metadata" || p.id.name === "generateMetadata")
    ) {
      return true;
    }
  }
  return false;
}

const noSeparator = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow dots, bullets, bars and slashes that hold facts apart on one line",
    },
    messages: {
      separator:
        '"{{text}}" holds facts apart with a separator. Give each fact its own MetaItem or MetaStat, write a sentence, or make the action a button (DESIGN.md › Copy › Metadata and separators).',
    },
    schema: [],
  },
  create(context) {
    return copyVisitor((node, text) => {
      if (!hasSeparator(node, text) || insideMetadata(node)) return;
      const words = text.replace(/\s+/g, " ").trim();
      context.report({
        node,
        messageId: "separator",
        data: { text: words.slice(0, 60) },
      });
    });
  },
};

const LOCALE_METHODS = new Set(["toLocaleString", "toLocaleDateString", "toLocaleTimeString"]);

const INTL_FORMATS = new Set(["DateTimeFormat", "NumberFormat", "RelativeTimeFormat"]);

function intlFormatOf(node) {
  return node.type === "MemberExpression" &&
    node.object.type === "Identifier" &&
    node.object.name === "Intl" &&
    node.property.type === "Identifier" &&
    INTL_FORMATS.has(node.property.name)
    ? node.property.name
    : null;
}

const noLocaleFormat = {
  meta: {
    type: "suggestion",
    docs: {
      description: "Disallow browser-locale date and number formatting",
    },
    messages: {
      locale:
        "{{what}} follows the browser's language or time zone. Use lib/format-time: one English format in the workspace's time zone.",
    },
    schema: [],
  },
  create(context) {
    const visit = (node) => {
      const format = intlFormatOf(node.callee);
      if (!format) return;
      // Reading the browser's zone isn't formatting.
      const parent = node.parent;
      if (
        parent.type === "MemberExpression" &&
        parent.object === node &&
        parent.property.type === "Identifier" &&
        parent.property.name === "resolvedOptions"
      ) {
        return;
      }
      context.report({
        node,
        messageId: "locale",
        data: { what: `Intl.${format}` },
      });
    };
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type === "MemberExpression" &&
          callee.property.type === "Identifier" &&
          LOCALE_METHODS.has(callee.property.name)
        ) {
          context.report({
            node,
            messageId: "locale",
            data: { what: `${callee.property.name}()` },
          });
          return;
        }
        visit(node);
      },
      NewExpression: visit,
    };
  },
};

const plugin = {
  meta: { name: "corvo-copy" },
  rules: {
    "no-dash": noDash,
    "no-three-dots": noThreeDots,
    "no-all-caps-text": noAllCapsText,
    "no-title-case-label": noTitleCaseLabel,
    "no-banned-class": noBannedClass,
    "no-banned-words": noBannedWords,
    "no-exclamation": noExclamation,
    "no-toast-error": noToastError,
    "no-locale-format": noLocaleFormat,
    "no-separator": noSeparator,
  },
};

export default plugin;
