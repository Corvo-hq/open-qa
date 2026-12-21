import { actionTargetSchema, runPhaseSchema, verdictSchema } from "./protocol/common";
import { runEventSchema } from "./protocol/events";

const REDACTED = "[redacted]";
const PROTOCOL_FIELDS = new Map<string, ReadonlySet<string>>([
  ["kind", new Set(runEventSchema.options.map((event) => event.shape.kind.value))],
  ["type", new Set(["page", "rendered"])],
  ["by", new Set(runEventSchema.options[0].shape.by.options)],
  ["phase", new Set([...runPhaseSchema.options, "replaying", "agent", "healing", "checking"])],
  ["modelAccess", new Set(["login", "env"])],
  ["mode", new Set(["auto", "review"])],
  ["outcome", new Set(["passed", "failed"])],
  ["cache", new Set(["saved", "pending", "unavailable"])],
  [
    "status",
    new Set(["passed", "failed", "completed", "incomplete", "skipped", "pass", "fail", "unknown"]),
  ],
  ["item", new Set(["do", "evidence", "wait", "scope", "other"])],
  ["category", new Set(["scope", "other"])],
  ["severity", new Set(["low", "medium", "high"])],
  ["failureType", new Set(["agent"])],
  ["originalVerdict", new Set(verdictSchema.options)],
  ["verdict", new Set(verdictSchema.options)],
  ["format", new Set(["rrweb"])],
  [
    "level",
    new Set([
      ...runEventSchema.options.flatMap(({ shape }) =>
        "level" in shape ? shape.level.options : []
      ),
      "semantic",
      "pixel",
      "hybrid",
    ]),
  ],
  ["layer", new Set(actionTargetSchema.options.map(({ shape }) => shape.layer.value))],
]);

// V8 can take seconds on the first use of one large alternation (measured from roughly 50,000
// characters, depending on the forms), which blocks the event loop past the stage's recording
// and keep-alive deadlines. Patterns stay well below that.
const MAX_PATTERN_LENGTH = 16_000;

type Match = { index: number; length: number };
type Search = (value: string, from: number) => Match | undefined;

// Replaces known secret values in everything the conductor persists. Adapters keep their own
// masking; this is the last boundary before the run store.
export class SecretRedactor {
  private secrets: string[] = [];
  private forms: string[] = [];
  private searches: Search[] = [];
  constructor(private readonly replacement = REDACTED) {}

  add(values: Iterable<string>): void {
    const next = new Set(this.secrets);
    for (const value of values) {
      if (value.length > 65536) throw new Error("Secret masking value exceeds size limit");
      if (value.length > 0) next.add(value);
    }
    if (
      next.size > 10000 ||
      [...next].reduce((total, value) => total + value.length, 0) > 1024 * 1024
    )
      throw new Error("Secret masking registry exceeds size limit");
    if (next.size === this.secrets.length) return;
    // Longest first, so a secret containing another is replaced whole.
    this.secrets = [...next].sort((a, b) => b.length - a.length);
    this.forms = [...new Set(this.secrets.flatMap(secretForms))].sort(
      (a, b) => b.length - a.length
    );
    const searches: Search[] = [];
    let sources: string[] = [];
    let length = 0;
    const flush = () => {
      if (!sources.length) return;
      const pattern = new RegExp(sources.join("|"), "g");
      searches.push((value, from) => {
        pattern.lastIndex = from;
        const match = pattern.exec(value);
        return match ? { index: match.index, length: match[0].length } : undefined;
      });
      sources = [];
      length = 0;
    };
    for (const form of this.forms) {
      const source = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (source.length > MAX_PATTERN_LENGTH) {
        // V8 rejects a compiled pattern with an alternative above roughly 32,000 characters,
        // so a form this long is searched as plain text. It keeps its place in the order.
        flush();
        searches.push((value, from) => {
          const index = value.indexOf(form, from);
          return index < 0 ? undefined : { index, length: form.length };
        });
        continue;
      }
      if (length + source.length > MAX_PATTERN_LENGTH) flush();
      sources.push(source);
      length += source.length + 1;
    }
    flush();
    this.searches = searches;
  }
  values(): readonly string[] {
    return this.secrets;
  }
  contains(value: string): boolean {
    return this.forms.some((form) => value.includes(form));
  }
  text(value: string): string {
    let result = "";
    let end = 0;
    for (const match of this.matches(value)) {
      result += value.slice(end, match.index) + this.replacement;
      end = match.index + match.length;
    }
    return end ? result + value.slice(end) : value;
  }
  // Matches as one alternation of every form would: leftmost first, then the longest form.
  private *matches(value: string): Generator<Match> {
    const next: (Match | null | undefined)[] = this.searches.map(() => undefined);
    let from = 0;
    for (;;) {
      let best: Match | undefined;
      for (const [i, search] of this.searches.entries()) {
        let match = next[i];
        if (match === undefined || (match && match.index < from))
          match = next[i] = search(value, from) ?? null;
        // Strictly earlier only: on a tie the earlier search wins, and it holds the longer forms.
        if (match && (!best || match.index < best.index)) best = match;
      }
      if (!best) return;
      yield best;
      from = best.index + best.length;
    }
  }
  stream() {
    let pending = "";
    return {
      push: (chunk: string): string => {
        const result = this.replace(pending + chunk);
        pending = result.pending;
        return result.text;
      },
      finish: (): string => {
        const result =
          pending.length < 4 && !this.contains(pending) ? pending : pending ? this.replacement : "";
        pending = "";
        return result;
      },
    };
  }
  private replace(value: string): { text: string; pending: string } {
    // Only a proper prefix at the tail can continue in the next chunk. The body
    // uses the same bulk matching as text(), rather than checking every form per byte.
    const tailStart = (start: number): number => {
      let end = value.length;
      for (const form of this.forms) {
        let index = value.indexOf(form[0]!, Math.max(start, value.length - form.length + 1));
        while (index >= 0 && index < end) {
          if (form.startsWith(value.slice(index))) {
            end = index;
            break;
          }
          index = value.indexOf(form[0]!, index + 1);
        }
      }
      return end;
    };
    let end = tailStart(0);
    // A suffix of an already complete match must not split that match. A match
    // starting at end stays buffered (e.g. base64 awaiting its padding).
    if (end < value.length)
      for (const match of this.matches(value)) {
        if (match.index >= end) break;
        if (match.index + match.length > end) end = tailStart(match.index + match.length);
      }
    return { text: this.text(value.slice(0, end)), pending: value.slice(end) };
  }
  json<T>(value: T): T {
    if (typeof value === "string") {
      const masked = this.text(value);
      // Redacting an origin or protocol must not invalidate URL fields at the store boundary.
      return (
        masked !== value && URL.canParse(value) && !URL.canParse(masked)
          ? "https://redacted.invalid/"
          : masked
      ) as T;
    }
    if (Array.isArray(value)) return value.map((item: unknown) => this.json(item)) as T;
    if (value === null || typeof value !== "object") return value;
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      // Preserve keys and only known enum/literal values, so short secrets cannot
      // invalidate events. Same-named tool/DOM fields with arbitrary values are masked.
      // The final scan still checks secrets colliding with this structural metadata.
      Object.defineProperty(result, key, {
        value:
          typeof item === "string" && PROTOCOL_FIELDS.get(key)?.has(item) ? item : this.json(item),
        enumerable: true,
        configurable: true,
        writable: true,
      });
    }
    return result as T;
  }
}

function secretForms(value: string): string[] {
  const escaped = JSON.stringify(value).slice(1, -1);
  const unicode = value
    .split("")
    .map((char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .join("");
  const forms = [value, escaped, escaped.replaceAll("<", "\\u003c"), unicode];
  try {
    const url = encodeURIComponent(value);
    let binary = "";
    for (const byte of new TextEncoder().encode(value)) binary += String.fromCharCode(byte);
    const base64 = btoa(binary);
    forms.push(
      url,
      url.replace(/%[A-F\d]{2}/g, (part) => part.toLowerCase()),
      new URLSearchParams({ value }).toString().slice(6),
      base64,
      base64.replace(/=+$/, ""),
      base64.replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "")
    );
  } catch {
    // Lone UTF-16 surrogates can still be matched in raw and JSON forms.
  }
  return forms;
}
