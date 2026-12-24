import { providerKeyPattern } from "./model-settings";
import { actionTargetSchema, runPhaseSchema, verdictSchema } from "./protocol/common";
import { browserCloseReasonSchema, browserIsolationSchema } from "./protocol/web";
import { findingSchema } from "./protocol/reviewer";
import { leaseFailureSchema, runEventSchema } from "./protocol/events";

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
  ["category", new Set(findingSchema.shape.category.options)],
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

const searchText =
  (form: string): Search =>
  (value, from) => {
    const index = value.indexOf(form, from);
    return index < 0 ? undefined : { index, length: form.length };
  };

function searchPattern(source: string): Search {
  const pattern = new RegExp(source, "g");
  return (value, from) => {
    pattern.lastIndex = from;
    const match = pattern.exec(value);
    return match ? { index: match.index, length: match[0].length } : undefined;
  };
}

// Together these match as one alternation of the forms in this order would.
function searchesForForms(forms: string[]): Search[] {
  const searches: Search[] = [];
  let sources: string[] = [];
  let length = 0;
  const flush = () => {
    if (sources.length) searches.push(searchPattern(sources.join("|")));
    sources = [];
    length = 0;
  };
  for (const form of forms) {
    const source = form.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (source.length > MAX_PATTERN_LENGTH) {
      // V8 rejects a compiled pattern with an alternative above roughly 32,000 characters,
      // so a form this long is searched as plain text. It keeps its place in the order.
      flush();
      searches.push(searchText(form));
      continue;
    }
    if (length + source.length > MAX_PATTERN_LENGTH) flush();
    sources.push(source);
    length += source.length + 1;
  }
  flush();
  return searches;
}

// Prefer complete registered values with punctuation, but a short registered
// prefix such as "sk-proj-" must not truncate a longer provider key.
function searchesFor(forms: string[]): Search[] {
  const literals: string[] = [];
  const keyPrefixes: string[] = [];
  for (const form of forms)
    (/^s(?:k(?:-[A-Za-z0-9_-]*)?)?$/.test(form) ? keyPrefixes : literals).push(form);
  return [
    ...searchesForForms(literals),
    searchPattern(providerKeyPattern.source),
    ...searchesForForms(keyPrefixes),
  ];
}

// Replaces known secret values in everything the conductor persists. Adapters keep their own
// masking; this is the last boundary before the run store.
export class SecretRedactor {
  private secrets: string[] = [];
  private forms: string[] = [];
  private searches = searchesFor([]);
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
    this.searches = searchesFor(this.forms);
  }
  values(): readonly string[] {
    return this.secrets;
  }
  contains(value: string): boolean {
    return providerKeyPattern.test(value) || this.forms.some((form) => value.includes(form));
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
  /** Additional masking for free text shared outside a run. */
  shareableText(value: string): string {
    return this.text(value)
      .replace(/[a-z][a-z\d+.-]*:\/\/[^\s<>"'`]+/gi, (match) => {
        try {
          const url = new URL(match);
          return url.protocol === "http:" || url.protocol === "https:"
            ? url.origin + url.pathname
            : "[URL omitted]";
        } catch {
          return "[URL omitted]";
        }
      })
      .replace(/(^|[\s("'`[=:])((?:\.{0,2}\/)[^\s?#<>"'`]*)[?#][^\s<>"'`]*/g, "$1$2")
      .replace(
        /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
        "[redacted]"
      )
      .replace(
        /\b(?:sk-[a-z\d_-]{10,}|gh[pousr]_[a-z\d_]+|github_pat_[a-z\d_]+|xox[baprs]-[a-z\d-]+|(?:AKIA|ASIA)[A-Z\d]{16}|eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)/gi,
        "[redacted]"
      )
      .replace(/\b(?:bearer|basic)\s+[\w.+=/-]+/gi, "[redacted]")
      .replace(
        /\b[\w-]*(?:authorization|cookie|password|passwd|api[_-]?key|token|secret(?:[_-]?(?:access[_-]?)?key)?|private[_-]?key|session[_-]?id)\\*["']?\s*[:=].*$/gim,
        "[redacted]"
      )
      .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
      .trim();
  }
  static sensitiveField(name: string) {
    return /password|passwd|passcode|(?:^|[^a-z])(?:pin|otp)(?:$|[^a-z])|verification[_ -]?code|one[_ -]?time[_ -]?(?:password|code)|密[碼码]|[驗验][證证][碼码]|口令|動態碼|动态码|secret|token|api[_ -]?key|cookie|authorization|session[_ -]?id/i.test(
      name
    );
  }
  stream() {
    let pending = "";
    let suppressKeyTail = false;
    return {
      push: (chunk: string): string => {
        if (suppressKeyTail) {
          chunk = chunk.replace(/^[A-Za-z0-9_-]+/, "");
          if (!chunk) return "";
          suppressKeyTail = false;
        }
        const result = this.replace(pending + chunk);
        if (
          result.pending.startsWith("sk-") &&
          providerKeyPattern.test(result.pending) &&
          !this.forms.some(
            (form) => form.length > result.pending.length && form.startsWith(result.pending)
          )
        ) {
          suppressKeyTail = true;
          pending = "";
          return result.text + this.replacement;
        }
        pending = result.pending;
        return result.text;
      },
      finish: (): string => {
        suppressKeyTail = false;
        const unfinishedSecret =
          pending.length >= 4 &&
          (this.forms.some((form) => form.startsWith(pending)) ||
            /^sk-(?:[A-Za-z0-9_]+$|ant-|proj-|svcacct-|admin-)/.test(pending));
        const result = unfinishedSecret || this.contains(pending) ? this.replacement : pending;
        pending = "";
        return result;
      },
    };
  }
  private replace(value: string): { text: string; pending: string } {
    // Only a proper prefix at the tail can continue in the next chunk. The body
    // uses the same bulk matching as text(), rather than checking every form per byte.
    const tailStart = (start: number): number => {
      // Hold a trailing raw escape until we know whether a key follows it.
      const keyTail = /(?:(?:\b|(?<=\\[nrt]))s(?:k(?:-[A-Za-z0-9_-]*)?)?|\\[nrt]?)$/.exec(value);
      let end = keyTail && keyTail.index >= start ? keyTail.index : value.length;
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
  // Only trusted event-log boundaries call this method. Tool data and nested
  // objects always use ordinary recursive redaction, even if they look like events.
  event<T extends { kind: string }>(event: T): T {
    const masked = this.json(event);
    if (
      event.kind === "view_opened" &&
      "isolation" in event &&
      browserIsolationSchema.safeParse(event.isolation).success
    )
      return { ...masked, isolation: event.isolation };
    if (
      event.kind === "view_closed" &&
      "reason" in event &&
      browserCloseReasonSchema.safeParse(event.reason).success
    )
      return { ...masked, reason: event.reason };
    if (
      event.kind === "lease_failed" &&
      "reason" in event &&
      leaseFailureSchema.safeParse(event.reason).success
    )
      return { ...masked, reason: event.reason };
    return masked;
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
    let suffix = 0;
    for (const [key, item] of Object.entries(value)) {
      // Preserve keys and only known enum/literal values, so short secrets cannot
      // invalidate events. Same-named tool/DOM fields with arbitrary values are masked.
      // The final scan still checks secrets colliding with this structural metadata.
      let name = key;
      if (providerKeyPattern.test(key)) {
        name = this.replacement;
        while (Object.hasOwn(result, name) || Object.hasOwn(value, name))
          name = `${this.replacement}-${++suffix}`;
      }
      Object.defineProperty(result, name, {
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
