import type { ReplayIndex, ReplayManifest, RunEvent } from "@corvo/qa-engine/protocol";
import { sensitiveName, typedValue } from "@corvo/qa-replay";
import { digest, type FieldTrace, type Span } from "./recording-scan";

export type ActionEvent = Extract<RunEvent, { kind: "action" }>;

/** Everything known about one typing action. Times are stage time, the recording's clock. */
export type TypingEvidence = {
  /** The action to judge, from the run log. */
  action: ActionEvent;
  /** Every action on its view in the run log, and in the stage's own log. */
  runActions: readonly ActionEvent[];
  stageActions: readonly ActionEvent[];
  /** How far run time is ahead of stage time at least; 0 when the run log does not say. */
  lead?: number;
  /** When the view was being recorded, from `recordingSessions`. */
  sessions: readonly Span[];
  /** What the recording shows keys doing, and the times it cannot speak for. */
  trace: FieldTrace;
};

// Keys reach the page within an action's own stage-logged run, give or take this much.
const SLACK_MS = 300;
const ran = (action: ActionEvent): Span => ({ start: action.t - action.ms, end: action.t });
/** The stretch of recording that has to be complete to judge an action the stage logged. */
export const typingWindow = (action: ActionEvent): Span => ({
  start: action.t - action.ms - SLACK_MS,
  end: action.t + SLACK_MS,
});
const within = (t: number, span: Span) => span.start <= t && t <= span.end;

const contents = new WeakMap<ActionEvent, string>();
/** Whether two log entries agree on everything the run log copies from the stage. */
function sameAction(a: ActionEvent, b: ActionEvent) {
  const [x, y] = [a, b].map((e) => {
    // The run log renumbers events and may delay them.
    const text = contents.get(e) ?? JSON.stringify({ ...e, seq: 0, t: 0 });
    contents.set(e, text);
    return text;
  });
  return x === y;
}

/** The stage's record of the action, the window around it and what fields took then. */
type Subject = { record: ActionEvent; window: Span; inputs: FieldTrace["inputs"] };
/**
 * What must all hold before typed text is shown. Each rule asks for proof, so anything missing,
 * unknown or unusual fails it and the text stays masked.
 */
export const TYPED_TEXT_RULES: Record<string, (e: TypingEvidence, s: Subject) => boolean> = {
  /** Both logs hold exactly one copy of this action, so what the stage saw is about it. */
  "one record": ({ action, runActions, stageActions, lead = 0 }, { record }) =>
    [runActions, stageActions].every(
      (log) => log.filter((e) => sameAction(e, action)).length === 1
    ) && action.t >= record.t + lead,
  /** The stage named the field it typed into, and no name of it reads as sensitive. */
  "plain name": (_, { record: { target } }) =>
    target?.layer === "semantic" &&
    // Without an element, the stage describes the document instead.
    target.role !== "document" &&
    !!(target.name || target.label)?.trim() &&
    ![target.name, target.label].some((name) => name && sensitiveName(name)),
  /** One recording session covers the whole window. */
  "one session": ({ sessions }, { window }) =>
    sessions.some((s) => s.start <= window.start && window.end <= s.end),
  /** Nothing recorded in the window is lost, unread or cut off. */
  "complete recording": ({ trace }, { window }) =>
    !trace.incomplete.some((span) => span.start <= window.end && window.start <= span.end),
  /**
   * Every field that took a value is described by the recording as plain: not a password, and no
   * sensitive attributes. This includes fields the page copied the text into, or out of.
   */
  "plain fields": (_, { inputs }) => inputs.every((i) => !i.masked && i.sensitive === false),
  /** Keys reached one field only. Without focus, the value came from the page. */
  "one focused field": (_, { inputs }) =>
    new Set(inputs.filter((i) => i.focused).map((i) => i.field)).size === 1,
  /** No other typing action was running when the field took the keys. */
  "no other typing": ({ stageActions }, { record, inputs }) =>
    !stageActions.some(
      (o) =>
        o !== record &&
        typedValue(o) !== null &&
        inputs.some((i) => i.focused && within(i.t, ran(o)))
    ),
  /** The field ended up holding what was typed, compared whole but for whitespace around it. */
  "same value": (_, { record, inputs }) => {
    const typed = typedValue(record)?.trim();
    return !!typed && inputs.findLast((i) => i.focused)?.value === digest(typed);
  },
};

/** The rules an action's evidence does not meet. */
export function unmetRules(evidence: TypingEvidence): string[] {
  const record = evidence.stageActions.find((e) => sameAction(e, evidence.action));
  if (!record) return Object.keys(TYPED_TEXT_RULES);
  const window = typingWindow(record);
  const inputs = evidence.trace.inputs.filter((i) => within(i.t, window));
  return Object.entries(TYPED_TEXT_RULES)
    .filter(([, holds]) => !holds(evidence, { record, window, inputs }))
    .map(([name]) => name);
}
/** Whether an action's typed text may be shown: the only place this is decided. */
export const typedTextProven = (evidence: TypingEvidence) => unmetRules(evidence).length === 0;

/**
 * When a view was being recorded, in stage time: from each `record_started` to the last event
 * saved before the matching `record_stopped`. After that event nothing says that recording was
 * still working, whether it stopped, died or has not written its next block yet.
 */
export function recordingSessions(
  view: string,
  { blocks }: Pick<ReplayIndex, "blocks">,
  stageEvents: readonly RunEvent[]
): Span[] {
  const sessions: Span[] = [];
  let start: number | null = null;
  const close = (until: number) => {
    const last = blocks.findLast((b) => b.t.first <= until)?.t.last;
    if (start !== null && last !== undefined && start <= last)
      sessions.push({ start, end: Math.min(last, until) });
    start = null;
  };
  for (const e of stageEvents) {
    if ((e.kind !== "record_started" && e.kind !== "record_stopped") || e.view !== view) continue;
    close(e.t);
    if (e.kind === "record_started") start = e.t;
  }
  close(Infinity);
  return sessions;
}

/** Stage time spans in which the manifest says a view's recording lost events. */
export function reportedLosses(
  view: ReplayManifest["views"][number],
  { blocks }: Pick<ReplayIndex, "blocks">
): Span[] {
  return view.segments.flatMap((segment, i) => {
    // Canvases hold no form fields; everything else can hide input.
    const missing = segment.missing.filter((reason) => reason !== "canvas");
    if (!missing.length) return [];
    // These two lose only what came after the segment's last event.
    const tail = missing.every((r) => r === "unflushed-tail" || r === "page-crash");
    const next = view.segments[i + 1];
    const from = tail
      ? blocks.findLast((b) => b.seq.last <= segment.lastSeq)?.t.last
      : blocks.find((b) => b.seq.last >= segment.firstSeq)?.t.first;
    const to = next && blocks.find((b) => b.seq.first >= next.firstSeq)?.t.first;
    return [{ start: from ?? 0, end: to ?? Infinity }];
  });
}
