import type { Page } from "playwright";
import type { RenderedContent } from "@corvo/qa-engine/protocol";

export const RENDERED_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const RENDERED_PATH = "/rendered";
export const renderedShell = `<!doctype html><html lang="en"><meta charset="utf-8"><title>Rendered view</title><style>
*{box-sizing:border-box}
body{margin:0;background:#f3f4f6;color:#18212f;font:16px/1.5 Arial,sans-serif}
main{max-width:980px;margin:40px auto;padding:32px;background:white;border:1px solid #d5dbe3;border-radius:12px}
h1{font-size:26px;margin:0 0 24px}
h2{font-size:18px;margin:0 0 8px}
article{border-top:1px solid #e5e7eb;padding:20px 0}
header{display:flex;gap:16px;align-items:baseline}
time{color:#526073;font-size:13px}
.content{white-space:pre-wrap;overflow-wrap:anywhere}
.embed{border-left:4px solid #5573cd;background:#f6f8fc;padding:16px;margin:14px 0;border-radius:4px}
.fields{display:flex;gap:24px;flex-wrap:wrap}
.field{min-width:120px}
footer{font-size:13px;color:#526073;margin-top:12px}
button{font:inherit;border:1px solid #c3cada;border-radius:6px;background:#edf1f8;color:#384968;padding:8px 14px;margin:8px 8px 0 0}
.sender{color:#526073;border-bottom:1px solid #e5e7eb;padding-bottom:20px;margin-bottom:24px}
table{border-collapse:collapse}
td,th{border:1px solid #d5dbe3;padding:8px}
pre{white-space:pre-wrap}
aside{border:2px solid #e29420;padding:12px;background:#fff4df}
</style><main aria-label="Rendered content"><h1>Waiting for content</h1></main></html>`;

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!
  );
function chatMarkup(content: Extract<RenderedContent, { template: "chat" }>) {
  const messages = content.messages
    .map((message) => {
      const embeds = (message.embeds ?? [])
        .map((embed) => {
          const fields = (embed.fields ?? [])
            .map(
              (field) =>
                `<div class="field"><strong>${escapeHtml(field.name)}</strong><div class="content">${escapeHtml(field.value)}</div></div>`
            )
            .join("");
          return (
            `<section class="embed">` +
            (embed.title ? `<h2>${escapeHtml(embed.title)}</h2>` : "") +
            (embed.description ? `<p class="content">${escapeHtml(embed.description)}</p>` : "") +
            `<div class="fields">${fields}</div>` +
            (embed.footer ? `<footer>${escapeHtml(embed.footer)}</footer>` : "") +
            `</section>`
          );
        })
        .join("");
      const buttons = (message.buttons ?? [])
        .map(
          (button) =>
            `<button type="button" disabled${button.url ? ` title="${escapeHtml(button.url)}"` : ""}>${escapeHtml(button.label)}</button>${button.url ? `<small class="meta">${escapeHtml(button.url)}</small>` : ""}`
        )
        .join("");
      return (
        `<article><header><strong>${escapeHtml(message.author)}</strong><time>${escapeHtml(message.time)}</time></header>` +
        `<p class="content">${escapeHtml(message.content)}</p>${embeds}${buttons}</article>`
      );
    })
    .join("");
  return `<h1>${escapeHtml(content.title)}</h1>${messages}`;
}
export async function renderContent(page: Page, content: RenderedContent, signal?: AbortSignal) {
  const html =
    content.template === "telegram"
      ? `<h1>${escapeHtml(content.title)}</h1>` +
        content.messages
          .map(
            (message, i) =>
              `<article><header><strong>${escapeHtml(message.author)}</strong><time>${escapeHtml(message.time)}</time></header><section data-message="${i}"></section>${(message.buttons ?? []).map((button) => `<button disabled>${escapeHtml(button.label)}</button>`).join("")}</article>`
          )
          .join("")
      : content.template === "chat"
        ? chatMarkup(content)
        : `<h1>${escapeHtml(content.subject)}</h1><div class="sender">From: ${escapeHtml(content.from)}</div><section aria-label="Email body"></section>`;
  signal?.throwIfAborted();
  await page.evaluate(
    ({ html, fragments }) => {
      const root = document.querySelector("main")!;
      root.innerHTML = html;
      for (const [selector, fragment] of fragments) {
        const parsed = new DOMParser().parseFromString(fragment, "text/html");
        const allowed = new Set([
          "aside",
          "p",
          "div",
          "span",
          "br",
          "hr",
          "h1",
          "h2",
          "h3",
          "h4",
          "h5",
          "h6",
          "strong",
          "b",
          "em",
          "i",
          "u",
          "s",
          "ul",
          "ol",
          "li",
          "blockquote",
          "pre",
          "code",
          "table",
          "thead",
          "tbody",
          "tfoot",
          "tr",
          "td",
          "th",
        ]);
        const dropped = new Set([
          "script",
          "style",
          "iframe",
          "object",
          "embed",
          "svg",
          "math",
          "form",
          "input",
          "button",
          "select",
          "textarea",
          "link",
          "meta",
          "base",
          "template",
        ]);
        const body = root.querySelector(selector)!;
        const pending: { node: Node; parent: Node }[] = [];
        for (const node of Array.from(parsed.body.childNodes).reverse())
          pending.push({ node, parent: body });
        while (pending.length) {
          const { node, parent } = pending.pop()!;
          if (node.nodeType === Node.TEXT_NODE) {
            parent.appendChild(document.createTextNode(node.textContent ?? ""));
            continue;
          }
          if (
            !(node instanceof Element) ||
            node.namespaceURI !== "http://www.w3.org/1999/xhtml" ||
            dropped.has(node.localName)
          )
            continue;
          const target = allowed.has(node.localName)
            ? parent.appendChild(document.createElement(node.localName))
            : parent;
          for (const child of Array.from(node.childNodes).reverse())
            pending.push({ node: child, parent: target });
        }
      }
    },
    {
      html,
      fragments:
        content.template === "email"
          ? [["section", content.html]]
          : content.template === "telegram"
            ? content.messages.map((message, i) => [`[data-message="${i}"]`, message.html])
            : [],
    }
  );
  signal?.throwIfAborted();
}
