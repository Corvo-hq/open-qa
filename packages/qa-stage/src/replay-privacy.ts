import type { RrwebEvent } from "@corvo/qa-engine/protocol";
import { SecretRedactor } from "@corvo/qa-engine";

const contentKeys = new Set(["text", "textContent", "value", "cssText", "rule", "fontSource"]);
export class ReplayPrivacy {
  private readonly redactor = new SecretRedactor("***");
  constructor(values: readonly string[]) {
    this.add(values);
  }
  add(values: readonly string[], minimumLength = 1) {
    this.redactor.add(values.filter((value) => value.length >= minimumLength));
  }
  text(text: string) {
    return this.redactor.text(text);
  }
  // Keys, discriminants, tag names and URLs are protocol structure, not content.
  value<T>(value: T, content = false): T {
    if (typeof value === "string") return (content ? this.text(value) : value) as T;
    if (Array.isArray(value)) return value.map((item) => this.value(item, content)) as T;
    if (value !== null && typeof value === "object")
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
          key,
          this.value(
            child,
            content ||
              contentKeys.has(key) ||
              key === "attributes" ||
              key === "message" ||
              key === "error"
          ),
        ])
      ) as T;
    return value;
  }
  event(event: RrwebEvent): RrwebEvent {
    const data = event.data;
    // rrweb Meta events retain a navigation URL outside DOM content fields.
    if (
      event.type === 4 &&
      data &&
      typeof data === "object" &&
      !Array.isArray(data) &&
      typeof data.href === "string" &&
      URL.canParse(data.href)
    )
      return { ...event, data: { ...this.value(data), href: this.url(data.href) } };
    return { ...event, data: this.value(data) };
  }
  url(value: string) {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    url.pathname = this.text(url.pathname);
    return url.href;
  }
}
