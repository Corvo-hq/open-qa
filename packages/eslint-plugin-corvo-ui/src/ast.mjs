// AST helpers the #668 UI lint rules share: where a string sits (a class
// list, a copy attribute, JSX text, code) decides which rules read it.

export const CLASS_CALLEES = new Set(["cn", "cva", "clsx", "twMerge"]);

export const NON_COPY_ATTRS = new Set([
  "className",
  "href",
  "src",
  "id",
  "key",
  "type",
  "rel",
  "target",
  "role",
  "variant",
  "size",
  "side",
  "align",
  "name",
  "htmlFor",
  "method",
  "tone",
  "mode",
  "autoComplete",
  "inputMode",
  "pattern",
  "lang",
  "dir",
  "sizes",
]);

const VALUE_ATTRS = new Set(["value", "defaultValue"]);

/**
 * A form control's value is data: <input>, <option>, a Select, Radio, Tabs
 * or Toggle item. A kit component's `value` is words on screen, as in
 * `<DetailRow value="On, last alert 09:39">`, and is read as copy.
 */
const FORM_ELEMENT =
  /^(?:[a-z]|(?:Select|Radio|Tabs|Toggle|Segmented|Command|Checkbox|Switch|Input|Textarea|Slider|DropdownMenuRadio|DropdownMenuCheckbox|RadioCard))/;

function isFormValue(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXAttribute") {
      const name = elementName(p.parent);
      return name === null || FORM_ELEMENT.test(name);
    }
  }
  return true;
}

/** Attributes, and object keys, whose value a person reads. */
export const COPY_ATTRS = new Set([
  "title",
  "aria-label",
  "placeholder",
  "label",
  "description",
  "alt",
  "hint",
  "tooltip",
  "disabledReason",
]);

export function calleeName(call) {
  const callee = call.callee;
  if (callee.type === "Identifier") return callee.name;
  if (callee.type === "MemberExpression" && callee.property.type === "Identifier") {
    const object = callee.object.type === "Identifier" ? `${callee.object.name}.` : "";
    return `${object}${callee.property.name}`;
  }
  return null;
}

export function enclosingCallee(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXAttribute") return null;
    if (p.type === "CallExpression") return calleeName(p);
  }
  return null;
}

export function enclosingAttr(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXAttribute") {
      return typeof p.name.name === "string" ? p.name.name : null;
    }
    if (p.type === "JSXElement" || p.type === "JSXFragment") return null;
  }
  return null;
}

export function elementName(opening) {
  const name = opening.name;
  if (name.type === "JSXIdentifier") return name.name;
  if (name.type === "JSXMemberExpression") {
    return `${name.object.name}.${name.property.name}`;
  }
  return null;
}

export function enclosingTag(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXElement") return elementName(p.openingElement);
  }
  return null;
}

export function insideJsx(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXElement" || p.type === "JSXFragment") return true;
  }
  return false;
}

const CODE_TAGS = new Set(["code", "kbd", "pre", "Kbd", "KbdGroup"]);

function insideCodeTag(node) {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "JSXAttribute") return false;
    if (p.type === "JSXElement" && CODE_TAGS.has(elementName(p.openingElement))) {
      return true;
    }
  }
  return false;
}

/** The key of the object property a string is the value of, through ?: and template text. */
export function propertyKeyOf(node) {
  let child = node;
  for (let p = node.parent; p; child = p, p = p.parent) {
    if (
      p.type === "TemplateLiteral" ||
      p.type === "ConditionalExpression" ||
      p.type === "LogicalExpression"
    ) {
      continue;
    }
    if (p.type === "Property" && p.value === child) {
      if (p.key.type === "Identifier") return p.key.name;
      if (p.key.type === "Literal") return String(p.key.value);
    }
    return null;
  }
  return null;
}

/** Module names, directives, type literals, keys, class lists, logs and test titles. */
export function isCode(node) {
  const p = node.parent;
  if (!p) return true;
  if (
    p.type === "ImportDeclaration" ||
    p.type === "ExportNamedDeclaration" ||
    p.type === "ExportAllDeclaration" ||
    p.type === "ImportExpression"
  ) {
    return true;
  }
  if (p.type === "ExpressionStatement" && p.directive) return true;
  if (p.type === "TSLiteralType") return true;
  if (p.type === "Property" && p.key === node) return true;
  if (p.type === "MemberExpression" && p.property === node) return true;
  const attr = enclosingAttr(node);
  if (VALUE_ATTRS.has(attr)) return isFormValue(node);
  if (attr && (NON_COPY_ATTRS.has(attr) || attr.startsWith("data-"))) {
    return true;
  }
  const callee = enclosingCallee(node);
  return Boolean(
    callee &&
    (CLASS_CALLEES.has(callee) ||
      callee.startsWith("console.") ||
      ["require", "describe", "it", "test"].includes(callee))
  );
}

export function textOf(node) {
  if (node.type === "Literal") {
    return typeof node.value === "string" ? node.value : null;
  }
  if (node.type === "TemplateElement") {
    return node.value.cooked ?? node.value.raw;
  }
  if (node.type === "JSXText") return node.value;
  return null;
}

export function copyVisitor(check) {
  const visit = (node) => {
    const text = textOf(node);
    if (text == null || !text.trim()) return;
    if (node.type !== "JSXText" && isCode(node)) return;
    if (insideCodeTag(node)) return;
    check(node, text);
  };
  return { Literal: visit, TemplateElement: visit, JSXText: visit };
}

/**
 * Where a person reads the words (DESIGN.md › Copy › Banned): JSX text, strings
 * written as JSX children, and the values of copy attributes and keys such as
 * `label`, `title` and `tooltip`.
 */
export function isUiText(node) {
  if (node.type === "JSXText") return true;
  const attr = enclosingAttr(node);
  if (attr) return COPY_ATTRS.has(attr);
  if (insideJsx(node)) return true;
  return COPY_ATTRS.has(propertyKeyOf(node));
}

export function uiTextVisitor(check) {
  return copyVisitor((node, text) => {
    if (isUiText(node)) check(node, text);
  });
}
