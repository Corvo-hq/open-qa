import { parseFragment, type DefaultTreeAdapterMap } from "parse5";
import type { InboxMessage } from "./vendor/gmail";

type Node = DefaultTreeAdapterMap["node"];
export interface EmailLink {
  text: string;
  url: string;
}
const hidden = new Set([
  "script",
  "style",
  "iframe",
  "object",
  "svg",
  "math",
  "template",
  "noscript",
]);
const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
/** Raw URLs remain in the adapter cache; only this projection may enter browser/agent data. */
export function projectEmail(message: InboxMessage, known: readonly string[]) {
  const links: EmailLink[] = [];
  const secrets = new Set(known.filter(Boolean));
  const local = new Set<string>();
  const urlPattern = /https?:\/\/[^\s<>"']+/g;
  const tokenLike = (value: string) =>
    value.length >= 16 || (value.length >= 12 && /[a-z]/i.test(value) && /\d/.test(value));
  const component = (value: string) => {
    if (value) (tokenLike(value) ? secrets : local).add(value);
  };
  const read = (node: Node, depth = 0): string => {
    if (depth > 100) return "";
    if ("tagName" in node && hidden.has(node.tagName)) return "";
    if ("value" in node) return node.nodeName === "#text" ? node.value : "";
    const value =
      "childNodes" in node ? node.childNodes.map((child) => read(child, depth + 1)).join("") : "";
    if ("tagName" in node && node.tagName === "a") {
      const href = node.attrs.find((attr) => attr.name === "href")?.value;
      try {
        const url = new URL(href ?? "");
        if (
          ["https:", "http:"].includes(url.protocol) &&
          !url.username &&
          !url.password &&
          value.trim()
        ) {
          links.push({ text: value.trim().slice(0, 200), url: url.href });
        }
      } catch {
        /* Unresolvable links stay inert text. */
      }
    }
    return (
      value +
      ("tagName" in node && ["a", "p", "div", "br", "li", "tr", "h1", "h2"].includes(node.tagName)
        ? "\n"
        : "")
    );
  };
  const body = read(parseFragment(message.html));
  const fields = [
    message.subject,
    message.from,
    message.text,
    body,
    ...links.map((link) => link.text),
  ];
  // URL ports and path/query digits are not verification codes.
  const codeWords = "(?:code|otp|pin|驗證碼|验证码)";
  for (const [index, field] of fields.entries()) {
    const withoutUrls = field.replace(urlPattern, " ");
    for (const match of withoutUrls.matchAll(/\b\d{4,8}\b/g)) {
      const before = withoutUrls.slice(0, match.index);
      const after = withoutUrls.slice(match.index + match[0].length);
      const nearCode =
        new RegExp(
          `(?:\\b${codeWords}|驗證碼|验证码)\\s*(?:(?:is|為|是)\\s*)?[:：#=–-]?\\s*$`,
          "i"
        ).test(before) ||
        new RegExp(`^\\s*(?:sign[ -]in\\s+|verification\\s+)?${codeWords}\\b`, "i").test(after);
      if (nearCode || (index === 0 && match[0].length >= 6)) secrets.add(match[0]);
    }
  }
  const urls = [
    ...links.map((link) => link.url),
    ...fields.flatMap((field) => [...field.matchAll(urlPattern)].map((match) => match[0])),
  ];
  for (const value of urls) {
    component(value);
    try {
      const url = new URL(value);
      for (const parameter of url.searchParams.values()) component(parameter);
      if (url.hash.length > 1) component(decodeURIComponent(url.hash.slice(1)));
      // Invitations can carry an opaque token in the path rather than a query.
      const tail = url.pathname.split("/").filter(Boolean).at(-1);
      if (tail) component(decodeURIComponent(tail));
    } catch {
      /* The complete URL above is still masked. */
    }
  }
  for (const value of [...local]) {
    local.add(encodeURIComponent(value));
    local.add(encodeURI(value));
  }
  for (const secret of [...secrets]) {
    secrets.add(encodeURIComponent(secret));
    secrets.add(encodeURI(secret));
  }
  const values = [...secrets].sort((a, b) => b.length - a.length);
  const mask = (value: string) => {
    value = value.replace(urlPattern, "•••");
    for (const secret of values) value = value.split(secret).join("•••");
    // Short URL components stay local and match whole tokens, never parts of words.
    for (const secret of [...local].sort((a, b) => b.length - a.length)) {
      const literal = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      value = value.replace(
        new RegExp(`(?<![\\p{L}\\p{N}_])${literal}(?![\\p{L}\\p{N}_])`, "gu"),
        "•••"
      );
    }
    return value;
  };
  const safe = {
    id: message.id,
    to: message.to,
    from: mask(message.from).slice(0, 500),
    subject: mask(message.subject).slice(0, 500),
    date: message.date,
    text: mask(body || message.text).slice(0, 6000),
    links: links.slice(0, 10).map((link) => ({ text: mask(link.text) })),
  };
  return {
    safe,
    links: links.slice(0, 10),
    secrets: values,
    html: `<pre>${escape(safe.text)}</pre>`,
  };
}
