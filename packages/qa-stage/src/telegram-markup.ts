import type { TelegramMessage } from "./telegram-api";

export function messageHtml(m: TelegramMessage): string {
  if (m.rich_message) return blocksHtml(m.rich_message.blocks);
  const text = m.text ?? m.caption ?? "";
  const entities = m.entities ?? m.caption_entities ?? [];
  if (text) return `<p>${entitiesHtml(text, entities)}</p>`;
  const kind = "unsupported message";
  return unrendered(kind);
}

export function messagePlain(m: TelegramMessage): string {
  if (m.rich_message) return blocksPlain(m.rich_message.blocks);
  return m.text ?? m.caption ?? "";
}

const href = (url: string) => esc(/^https?:\/\//i.test(url) ? url : "#");

export const esc = (s: string) =>
  s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
const unrendered = (what: string) => `<aside>unrendered: ${esc(what)}</aside>`;

const WRAP: Record<string, [string, string]> = {
  bold: ["<b>", "</b>"],
  italic: ["<i>", "</i>"],
  underline: ["<u>", "</u>"],
  strikethrough: ["<s>", "</s>"],
  spoiler: ['<span class="spoiler">', "</span>"],
  code: ["<code>", "</code>"],
  pre: ["<pre>", "</pre>"],
  blockquote: ["<blockquote>", "</blockquote>"],
  expandable_blockquote: ["<blockquote>", "</blockquote>"],
};

function entitiesHtml(
  text: string,
  entities: NonNullable<TelegramMessage["entities"]>[number][]
): string {
  const opens = new Map<number, string[]>();
  const closes = new Map<number, string[]>();
  const sorted = [...entities].sort((a, b) => a.offset - b.offset || b.length - a.length);
  for (const e of sorted) {
    if (!e.length || e.offset + e.length > text.length) continue;
    const slice = text.slice(e.offset, e.offset + e.length);
    let pair = WRAP[e.type];
    if (e.type === "text_link") pair = [`<a href="${href(e.url ?? "")}">`, "</a>"];
    if (e.type === "url") pair = [`<a href="${href(slice)}">`, "</a>"];
    if (e.type === "mention" || e.type === "bot_command" || e.type === "hashtag")
      pair = ['<span class="link">', "</span>"];
    if (!pair) pair = ["<aside>", "</aside>"];
    (opens.get(e.offset) ?? opens.set(e.offset, []).get(e.offset)!).push(pair[0]);
    (
      closes.get(e.offset + e.length) ??
      closes.set(e.offset + e.length, []).get(e.offset + e.length)!
    ).unshift(pair[1]);
  }
  let out = "";
  for (let i = 0; i <= text.length; i++) {
    out += (closes.get(i) ?? []).join("") + (opens.get(i) ?? []).join("");
    if (i < text.length) out += text[i] === "\n" ? "<br>" : esc(text[i]);
  }
  return out;
}

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value.slice(0, 200) : [];
}
function inlineHtml(value: unknown, depth = 0): string {
  if (depth > 20) return unrendered("nested content");
  if (typeof value === "string") return esc(value).replace(/\n/g, "<br>");
  if (Array.isArray(value))
    return array(value)
      .map((item) => inlineHtml(item, depth + 1))
      .join("");
  if (value == null) return "";
  const node = object(value),
    type = String(node.type ?? "unknown"),
    inner = inlineHtml(node.text, depth + 1);
  if (type === "url" || type === "text_link")
    return `<a href="${href(String(node.url ?? ""))}">${inner}</a>`;
  const pair = WRAP[type];
  return pair ? pair[0] + inner + pair[1] : unrendered(`inline ${type}`) + inner;
}
function inlinePlain(value: unknown, depth = 0): string {
  if (depth > 20) return "[unrendered]";
  if (typeof value === "string") return value;
  if (Array.isArray(value))
    return array(value)
      .map((item) => inlinePlain(item, depth + 1))
      .join("");
  return value == null ? "" : inlinePlain(object(value).text, depth + 1);
}
function blocksHtml(value: unknown, depth = 0): string {
  if (depth > 20) return unrendered("nested blocks");
  return array(value)
    .map((value) => {
      const b = object(value),
        text = inlineHtml(b.text),
        type = String(b.type ?? "unknown");
      switch (type) {
        case "paragraph":
          return `<p>${text}</p>`;
        case "heading":
          return `<h4>${text}</h4>`;
        case "pre":
          return `<pre>${esc(String(b.text ?? ""))}</pre>`;
        case "blockquote":
          return `<blockquote>${blocksHtml(b.blocks, depth + 1)}</blockquote>`;
        case "divider":
          return "<hr>";
        case "list":
          return `<ul>${array(b.items)
            .map((value) => {
              const item = object(value);
              return `<li>${esc(String(item.label ?? ""))}${blocksHtml(item.blocks, depth + 1)}</li>`;
            })
            .join("")}</ul>`;
        case "table":
          return `<table>${array(b.cells)
            .map(
              (row) =>
                `<tr>${array(row)
                  .map((value) => {
                    const cell = object(value),
                      tag = cell.is_header ? "th" : "td";
                    return `<${tag}>${inlineHtml(cell.text)}</${tag}>`;
                  })
                  .join("")}</tr>`
            )
            .join("")}</table>`;
        default:
          return unrendered(`block ${type}`);
      }
    })
    .join("");
}
function blocksPlain(value: unknown, depth = 0): string {
  if (depth > 20) return "[unrendered]";
  return array(value)
    .map((value) => {
      const b = object(value);
      if (b.type === "list")
        return array(b.items)
          .map((value) => {
            const item = object(value);
            return `${String(item.label ?? "")} ${blocksPlain(item.blocks, depth + 1)}`;
          })
          .join("\n");
      if (b.type === "blockquote") return blocksPlain(b.blocks, depth + 1);
      if (b.type === "table")
        return array(b.cells)
          .map((row) =>
            array(row)
              .map((value) => inlinePlain(object(value).text))
              .join(" | ")
          )
          .join("\n");
      if (b.type === "divider") return "---";
      return inlinePlain(b.text);
    })
    .join("\n");
}
