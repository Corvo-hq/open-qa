import type { ReplayAssets, RrwebEvent } from "@corvo/qa-engine/protocol";

type ReportAssets = Record<string, { mime: string; content: string; css: boolean }>;
const EMPTY = "data:,";
export const assetMime =
  /^(image\/[a-z0-9.+-]+|text\/css|font\/[a-z0-9.+-]+|application\/((?:x-)?font-[a-z0-9-]+|vnd.ms-fontobject|octet-stream))$/i;
export function embeddedAssets(index: ReplayAssets, files: Map<string, Buffer>) {
  const cache = new Map<string, string>();
  const resources: ReportAssets = {};
  const contentKeys = new Map<string, string>();
  const active = new Set<string>();
  function address(value: string, base?: string): string {
    if (value.startsWith("#")) return value;
    const data = /^data:([^;,]+);base64,([a-z0-9+/=]+)$/i.exec(value);
    if (data && assetMime.test(data[1]) && data[1] !== "text/css")
      return resource(data[1], data[2], false);
    let url: URL;
    try {
      url = new URL(value, base);
    } catch {
      return EMPTY;
    }
    const fragment = url.hash;
    url.hash = "";
    const key = url.href;
    if (cache.has(key)) return cache.get(key)! + fragment;
    const asset = index[key];
    if (!asset || active.has(key)) return EMPTY;
    const body = files.get(asset.hash);
    if (!body) return EMPTY;
    active.add(key);
    const isCss = asset.mime === "text/css";
    const content = isCss ? css(body.toString("utf8"), key) : body.toString("base64");
    const result = resource(asset.mime, content, isCss);
    active.delete(key);
    cache.set(key, result);
    return result + fragment;
  }
  function resource(mime: string, content: string, css: boolean) {
    const key = JSON.stringify([mime, content]);
    const existing = contentKeys.get(key);
    if (existing) return existing;
    const ref = `open-qa-asset:${contentKeys.size}`;
    contentKeys.set(key, ref);
    resources[ref] = { mime, content, css };
    return ref;
  }
  function decodeCss(value: string) {
    return value.replace(/\\([\da-f]{1,6})\s?|\\([^\n\r\f])/gi, (_, hex: string, char: string) =>
      hex ? String.fromCodePoint(Math.min(parseInt(hex, 16), 0x10ffff) || 0xfffd) : char
    );
  }
  function css(value: string, base?: string) {
    // Only URL tokens are decoded: Tailwind selectors and CSS strings need their escapes.
    const tokens =
      /\/\*[\s\S]*?\*\/|((?:[-\w]|\\(?:[\da-f]{1,6}\s?|[^\n\r\f]))+)|@((?:[-\w]|\\(?:[\da-f]{1,6}\s?|[^\n\r\f]))+)|\\[\s\S]|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/gi;
    let result = "",
      end = 0;
    for (let token = tokens.exec(value); token; token = tokens.exec(value)) {
      result += value.slice(end, token.index);
      let replacement = token[0];
      // Consume identifiers even without a following '(' to avoid retrying every suffix.
      const isUrl =
        token[1] && value[tokens.lastIndex] === "(" && decodeCss(token[1]).toLowerCase() === "url";
      const isImport = token[2] && decodeCss(token[2]).toLowerCase() === "import";
      if (isUrl || isImport) {
        const start = tokens.lastIndex + (isUrl ? 1 : 0);
        const target = (
          isUrl
            ? /^\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)'|((?:\\[\s\S]|[^)\\])*))\s*\)/
            : /^\s*(?:"((?:\\[\s\S]|[^"\\])*)"|'((?:\\[\s\S]|[^'\\])*)')/
        ).exec(value.slice(start));
        if (target) {
          const url = target[1] ?? target[2] ?? target[3];
          replacement = `${isImport ? "@import " : ""}url("${address(decodeCss(url.trim()), base)}")`;
          // Consume the entire URL before its quotes can be mistaken for CSS strings.
          tokens.lastIndex = start + target[0].length;
        }
      }
      result += replacement;
      end = tokens.lastIndex;
    }
    return result + value.slice(end);
  }
  function rewrite(event: RrwebEvent, base?: string): RrwebEvent {
    function visit(value: unknown, key = "", parentTag = ""): unknown {
      if (typeof value === "string") {
        if (
          key === "_cssText" ||
          key === "style" ||
          key === "cssText" ||
          key === "rule" ||
          key === "fontSource" ||
          (key === "textContent" && parentTag === "style")
        )
          return css(value, base);
        if (key === "srcset") return "";
        if (["src", "href", "xlink:href", "poster", "background", "rr_dataURL"].includes(key))
          return address(value, base);
        return value;
      }
      if (key === "style" && value && typeof value === "object" && !Array.isArray(value))
        return Object.fromEntries(
          Object.entries(value).map(([name, entry]) => [
            name,
            typeof entry === "string"
              ? css(entry, base)
              : Array.isArray(entry)
                ? entry.map((part) => (typeof part === "string" ? css(part, base) : part))
                : entry,
          ])
        );
      if (Array.isArray(value)) return value.map((entry) => visit(entry, key, parentTag));
      if (!value || typeof value !== "object") return value;
      const record = value as Record<string, unknown>;
      const tag = typeof record.tagName === "string" ? record.tagName.toLowerCase() : parentTag;
      return Object.fromEntries(
        Object.entries(record)
          .filter(([name]) => !/^on/i.test(name) && name !== "srcdoc")
          .map(([name, entry]) => [name, visit(entry, name, tag)])
      );
    }
    const result = visit(event) as RrwebEvent;
    // CSSStyleDeclaration.setProperty mutations carry CSS under set.value.
    if (
      result.type === 3 &&
      result.data &&
      typeof result.data === "object" &&
      "source" in result.data &&
      result.data.source === 13 &&
      "set" in result.data
    ) {
      const set = result.data.set;
      if (set && typeof set === "object" && "value" in set && typeof set.value === "string")
        set.value = css(set.value, base);
    }
    return result;
  }
  return { rewrite, resources };
}
