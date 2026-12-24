import type { RunEvent } from "@corvo/qa-engine/protocol";

/** Shown in place of any typed value that could be a secret. */
export const MASKED_TEXT = "••••";
// The stage replaces secret values and {{secrets.*}} references with this token before logging.
const STAGE_MASK = "***";
// The conductor's secret redactor writes this in place of registered secret values.
const REDACTED = "[redacted]";
const SECRET_REFERENCE = /\{\{\s*secrets\./i;
// Studio's run text redaction (run-steps.ts) shares this rule.
export const SECRET_ASSIGNMENT = /\b(password|token|authorization|cookie|secret)\s*[:=]\s*\S+/gi;
// Names of fields whose contents must never be replayed as text. A bare "code" counts: that is what
// many one-time code fields are called.
const SENSITIVE_FIELD =
  /pass(?:word|code|phrase)?|pwd|密碼|密码|口令|暗碼|\bpin(?: ?code)?\b|\bt?otp(?: ?code)?\b|\b[2m]fa\b|one[- ]?time|\bcodes?\b|(?:verification|security|auth|access|sms) ?code|[驗認]證碼|[验认]证码|安全[碼码]|secret|token|api ?key|credential|\bcvv2?\b|\bcvc2?\b|\bcsc\b|card ?num(?:ber)?|信用卡/i;
/** True when a field's name, label or attribute reads as a password, code, key or card field. */
export const sensitiveName = (name: string) =>
  // The stage masks secrets inside names too; what such a name says is not known.
  name.includes(STAGE_MASK) ||
  name.includes(REDACTED) ||
  SENSITIVE_FIELD.test(
    // cardNumber, otp_code and pin-code read as words.
    name.replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[^\p{L}\p{N}]+/gu, " ")
  );

export type ActionKind =
  | "click"
  | "dblclick"
  | "drag"
  | "type"
  | "press"
  | "select"
  | "scroll"
  | "goto"
  | "wait"
  | "other";
export interface ReplayPoint {
  x: number;
  y: number;
}
/** One browser action on a recorded view, in run-relative milliseconds and viewport pixels. */
export interface ReplayAction {
  seq: number;
  view: string;
  step: string | null;
  actor: string | null;
  start: number;
  end: number;
  tool: string;
  kind: ActionKind;
  label: string;
  point: ReplayPoint | null;
  to: ReplayPoint | null;
  role: string | null;
  name: string | null;
  ok: boolean;
  before: boolean;
  after: boolean;
  beforeShotMasked?: boolean;
  shotMasked?: boolean;
  changed: boolean | null;
}

type ActionEvent = Extract<RunEvent, { kind: "action" }>;
type Target = NonNullable<ActionEvent["target"]>;
const kinds: Record<string, ActionKind> = {
  web_click: "click",
  screen_click: "click",
  screen_double_click: "dblclick",
  screen_drag: "drag",
  web_fill: "type",
  screen_type: "type",
  web_press: "press",
  screen_key: "press",
  web_select: "select",
  web_scroll: "scroll",
  screen_scroll: "scroll",
  web_goto: "goto",
  web_open_window: "goto",
  web_back: "goto",
  web_reload: "goto",
  web_wait_for: "wait",
};
export const isReplayTool = (tool: string) => /^(?:web|screen)_/.test(tool);

function clip(text: string, max = 32) {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max ? chars.slice(0, max - 1).join("") + "…" : chars.join("");
}

/** True when a target looks like a password, one-time code, key or card field. */
export function sensitiveTarget(target: Target | undefined) {
  if (!target || target.layer !== "semantic") return false;
  return [target.name, target.label].some((text) => !!text && sensitiveName(text));
}

/** True when a typed value is, contains or references a secret under the run redaction rules. */
export function secretValue(value: string) {
  SECRET_ASSIGNMENT.lastIndex = 0;
  return (
    value.includes(STAGE_MASK) ||
    value.includes(REDACTED) ||
    SECRET_REFERENCE.test(value) ||
    SECRET_ASSIGNMENT.test(value)
  );
}

function typed(value: unknown, target: Target | undefined, sanitize: (text: string) => string) {
  const values = Array.isArray(value) ? value : [value];
  const text = values.filter((v) => typeof v === "string").join(", ");
  if (!text) return "";
  // Anything the caller's redaction would change is a secret too.
  return sensitiveTarget(target) ||
    sanitize(text) !== text ||
    values.some((v) => typeof v === "string" && secretValue(v))
    ? MASKED_TEXT
    : clip(text);
}
// Autofill tokens browsers and password managers treat as secret.
const SENSITIVE_AUTOCOMPLETE = /password|one-time-code|cc-number|cc-csc|cc-exp/i;
/**
 * Whether recorded form field attributes describe a password, code, key or card field. rrweb marks
 * a field that was ever a password input with data-rr-is-password, even after the page shows it.
 */
export function sensitiveField(attributes: Readonly<Record<string, unknown>>) {
  const text = (name: string) => {
    const value = attributes[name];
    return typeof value === "string" ? value : "";
  };
  return (
    text("type").toLowerCase() === "password" ||
    "data-rr-is-password" in attributes ||
    SENSITIVE_AUTOCOMPLETE.test(text("autocomplete")) ||
    ["name", "id", "aria-label", "placeholder"].some((name) => sensitiveName(text(name)))
  );
}

/** The text an action typed, for checking it against the recording. */
export function typedValue(event: Pick<ActionEvent, "tool" | "args">) {
  const value = event.tool === "web_fill" ? event.args.value : event.args.text;
  return (event.tool === "web_fill" || event.tool === "screen_type") && typeof value === "string"
    ? value
    : null;
}

const KEY = /^((?:(?:Shift|Control|ControlOrMeta|Alt|Meta)\+)*)(.+)$/su;
const NAMED_KEY =
  /^(?:Enter|Tab|Escape|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(?:Up|Down|Left|Right)|F(?:[1-9]|1\d|2[0-4]))$/;
/**
 * Whether a key press may be named. The whole text must be known modifiers and one key that types
 * nothing: a named key, or a character in a shortcut. Any other key may be part of a secret.
 */
function plainKey(value: string) {
  const [, modifiers, key] = KEY.exec(value) ?? ["", "", ""];
  return NAMED_KEY.test(key) || ([...key].length === 1 && /Control|Alt|Meta/.test(modifiers));
}

function scrollArrow(args: ActionEvent["args"]) {
  const x = typeof args.deltaX === "number" ? args.deltaX : 0;
  const y = typeof args.deltaY === "number" ? args.deltaY : 0;
  if (Math.abs(x) > Math.abs(y)) return x < 0 ? "←" : "→";
  return y < 0 ? "↑" : "↓";
}

function pagePath(url: unknown) {
  if (typeof url !== "string") return "";
  try {
    const parsed = new URL(url);
    return clip(parsed.pathname || "/", 40);
  } catch {
    return "";
  }
}

/**
 * The cursor label for an action: Click, Double click, Type "…", Press Enter, Select "…",
 * Scroll ↓, Drag or Go to /path. `sanitize` applies the caller's run text redaction to everything
 * shown. Typed text stays masked unless `visible` says the recording showed it in a plain field,
 * and is masked anyway for secrets and sensitive field names.
 */
export function actionLabel(
  event: ActionEvent,
  sanitize: (text: string) => string = (t) => t,
  visible = false
) {
  const args = event.args;
  let label: string;
  switch (event.tool) {
    case "web_click":
    case "screen_click":
      label = "Click";
      break;
    case "screen_double_click":
      label = "Double click";
      break;
    case "screen_drag":
      label = "Drag";
      break;
    case "web_fill":
    case "screen_type": {
      const text = visible ? typed(typedValue(event), event.target, sanitize) : MASKED_TEXT;
      label = text === MASKED_TEXT ? `Type "${MASKED_TEXT}"` : `Type "${text}"`;
      break;
    }
    case "web_press":
    case "screen_key":
      label =
        "Press " +
        (typeof args.key !== "string"
          ? "key"
          : plainKey(args.key)
            ? clip(sanitize(args.key), 24)
            : MASKED_TEXT);
      break;
    case "web_select": {
      const text = typed(args.values, event.target, sanitize);
      label = text === MASKED_TEXT ? `Select "${MASKED_TEXT}"` : `Select "${text}"`;
      break;
    }
    case "web_scroll":
    case "screen_scroll":
      label = "Scroll " + scrollArrow(args);
      break;
    case "web_goto":
    case "web_open_window":
      label = "Go to " + (sanitize(pagePath(args.url)) || "page");
      break;
    case "web_back":
      label = "Go back";
      break;
    case "web_reload":
      label = "Reload";
      break;
    case "web_wait_for":
      label =
        typeof args.text === "string"
          ? `Wait for "${secretValue(args.text) ? MASKED_TEXT : sanitize(clip(args.text))}"`
          : "Wait";
      break;
    default:
      label = sanitize(clip(event.tool.replace(/^(?:web|screen)_/, "").replace(/[._-]/g, " ")));
  }
  return event.ok ? label : label + " (failed)";
}

function targetPoint(target: Target | undefined): ReplayPoint | null {
  if (!target) return null;
  if (target.point) return target.point;
  if (target.layer === "pixel")
    return {
      x: (target.x * target.viewport.width) / target.image.width,
      y: (target.y * target.viewport.height) / target.image.height,
    };
  return null;
}

function dragEnd(event: ActionEvent): ReplayPoint | null {
  const target = event.target;
  if (target?.layer === "pixel" && target.end)
    return {
      x: (target.end.x * target.viewport.width) / target.image.width,
      y: (target.end.y * target.viewport.height) / target.image.height,
    };
  const to = event.args.to;
  return Array.isArray(to) && typeof to[0] === "number" && typeof to[1] === "number"
    ? { x: to[0], y: to[1] }
    : null;
}

/**
 * Browser actions of every view, in run order, ready for the replay overlay. `visibleText` lists
 * the actions whose typed text the recording showed in the field they typed into; every other
 * typed value is masked.
 */
export function replayActions(
  events: readonly RunEvent[],
  sanitize: (text: string) => string = (t) => t,
  visibleText: ReadonlySet<number> = new Set(),
  limit = 5000
): ReplayAction[] {
  const actions: ReplayAction[] = [];
  for (const event of events) {
    if (event.kind !== "action" || !event.view || !isReplayTool(event.tool)) continue;
    if (actions.length >= limit) break;
    const target = event.target;
    const semantic = target?.layer === "semantic" ? target : undefined;
    const kind = kinds[event.tool] ?? "other";
    actions.push({
      seq: event.seq,
      view: event.view,
      step: event.step ?? null,
      actor: event.actor ?? null,
      start: Math.max(0, event.t - event.ms),
      end: event.t,
      tool: event.tool,
      kind,
      label: actionLabel(event, sanitize, visibleText.has(event.seq)),
      // Navigation targets describe the document, not a point on it.
      point: kind === "goto" ? null : targetPoint(target),
      to: kind === "drag" ? dragEnd(event) : null,
      role:
        semantic?.role && semantic.role !== "document" ? clip(sanitize(semantic.role), 40) : null,
      name:
        semantic && semantic.role !== "document" && (semantic.name || semantic.label)
          ? clip(sanitize((semantic.name || semantic.label)!), 48)
          : null,
      ok: event.ok,
      before: !!event.beforeShot,
      after: !!event.shot,
      beforeShotMasked: event.beforeShotMasked,
      shotMasked: event.shotMasked,
      changed: event.changed ?? null,
    });
  }
  return actions;
}

/** The cursor label plus the element it acted on, for captions and lists. */
export function actionCaption(action: Pick<ReplayAction, "label" | "kind" | "name" | "ok">) {
  if (!action.name) return action.label;
  const label = action.ok ? action.label : action.label.replace(/ \(failed\)$/, "");
  const into = action.kind === "type" || action.kind === "press" || action.kind === "select";
  const text = `${label}${into ? " in" : ""} “${action.name}”`;
  return action.ok ? text : text + " (failed)";
}

/** The moment the input reached the page: actions are logged when they finish. */
export const actionMoment = (action: Pick<ReplayAction, "start" | "end">) =>
  Math.max(action.start, action.end - 60);
