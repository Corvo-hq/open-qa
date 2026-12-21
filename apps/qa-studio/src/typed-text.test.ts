import { describe, expect, it } from "vitest";
import type { ReplayIndex, ReplayManifest, RunEvent } from "@corvo/qa-engine/protocol";
import { digest } from "./recording-scan";
import {
  recordingSessions,
  reportedLosses,
  TYPED_TEXT_RULES,
  typedTextProven,
  unmetRules,
  type ActionEvent,
  type TypingEvidence,
} from "./typed-text";

// Ada is typed into Name from 5 s to 5.1 s; the window to prove is 4.7 s to 5.4 s.
const action = (change: Partial<ActionEvent> = {}): ActionEvent => ({
  kind: "action",
  by: "agent",
  seq: 1,
  view: "web",
  t: 5100,
  ms: 100,
  tool: "web_fill",
  args: { value: "Ada" },
  target: { layer: "semantic", role: "textbox", name: "Name" },
  ok: true,
  ...change,
});
type Input = TypingEvidence["trace"]["inputs"][number];
const input = (change: Partial<Input> = {}): Input => ({
  t: 5050,
  field: "1:1",
  focused: true,
  sensitive: false,
  masked: false,
  value: digest("Ada"),
  ...change,
});
const evidence = (change: Partial<TypingEvidence> = {}): TypingEvidence => {
  const run = action({ t: 5900, seq: 40 });
  return {
    action: run,
    runActions: [run],
    stageActions: [action()],
    sessions: [{ start: 0, end: 60000 }],
    trace: { inputs: [input()], incomplete: [] },
    ...change,
  };
};
const recorded = (...inputs: Input[]) => evidence({ trace: { inputs, incomplete: [] } });
const lost = (start: number, end: number) =>
  evidence({ trace: { inputs: [input()], incomplete: [{ start, end }] } });
const logged = (record: ActionEvent) =>
  evidence({ action: record, runActions: [record], stageActions: [record] });
const into = (target: ActionEvent["target"]) => logged(action({ target }));
const beside = (other: Partial<ActionEvent>) =>
  evidence({ stageActions: [action(), action({ args: { value: "x" }, ...other })] });

it("shows typed text when every rule holds, and at the edges of each one", () => {
  for (const e of [
    evidence(),
    into({ layer: "semantic", role: "textbox", label: "Name" }),
    // The recording covers exactly the window, and what it lost is just outside.
    evidence({ sessions: [{ start: 4700, end: 5400 }] }),
    lost(0, 4699),
    lost(5401, Infinity),
    // A page may mirror the text into a plain field nobody focused.
    recorded(input(), input({ field: "1:2", focused: false })),
    // What happened outside the window says nothing about it.
    recorded(input({ t: 4600, field: "1:2", sensitive: true }), input()),
    // Another typing action that ended before the keys arrived.
    beside({ t: 4900 }),
    // The run log is on a measured clock: the stage started before the run, or after it.
    evidence({ action: action({ t: 3100 }), offset: -2000 }),
    evidence({ offset: 800 }),
  ]) {
    expect(unmetRules(e)).toEqual([]);
    expect(typedTextProven(e)).toBe(true);
  }
});

// Each case breaks one rule and no other, so dropping or loosening that rule shows the text.
const broken: Record<string, Record<string, TypingEvidence>> = {
  "one record": {
    "logged twice in the run": evidence({ runActions: [action(), action({ t: 9000 })] }),
    "logged twice by the stage": evidence({ stageActions: [action(), action({ t: 9000 })] }),
    "logged by the run before the stage": evidence({ action: action({ t: 5000 }) }),
    "logged before the stage on the measured clock": evidence({ offset: 801 }),
  },
  "plain name": {
    "no target": into(undefined),
    "a point on the screen": into({
      layer: "pixel",
      x: 1,
      y: 1,
      viewport: { width: 800, height: 600 },
      image: { width: 800, height: 600 },
    }),
    "a field without a name": into({ layer: "semantic", role: "textbox" }),
    "a blank name": into({ layer: "semantic", role: "textbox", name: " " }),
    "the document, not a field": into({ layer: "semantic", role: "document", name: "Shop" }),
    "a sensitive name": into({ layer: "semantic", role: "textbox", name: "Verification code" }),
    "a sensitive label": into({ layer: "semantic", name: "Six digits", label: "one-time code" }),
    "a name the stage masked": into({ layer: "semantic", role: "textbox", name: "Reply to ***" }),
  },
  "one session": {
    "never recorded": evidence({ sessions: [] }),
    "stopped within the window": evidence({ sessions: [{ start: 0, end: 5399 }] }),
    "started within the window": evidence({ sessions: [{ start: 4701, end: 60000 }] }),
    "stopped before it": evidence({ sessions: [{ start: 0, end: 4000 }] }),
    "stopped and restarted within it": evidence({
      sessions: [
        { start: 0, end: 5100 },
        { start: 5100, end: 60000 },
      ],
    }),
  },
  "complete recording": {
    "its start lost": lost(0, 4700),
    "its middle lost": lost(5060, 5070),
    "its end lost": lost(5400, Infinity),
  },
  "plain fields": {
    "a sensitive field": recorded(input({ sensitive: true })),
    "a field the recording did not describe": recorded(input({ sensitive: null })),
    "a copy in a sensitive field": recorded(
      input(),
      input({ field: "1:2", focused: false, sensitive: true })
    ),
    "a copy recorded as asterisks": recorded(
      input(),
      input({ field: "1:2", focused: false, masked: true, value: digest("***") })
    ),
  },
  "one focused field": {
    "two focused fields": recorded(input(), input({ field: "1:2" })),
  },
  "no other typing": {
    "typing at the same time": beside({ t: 5090, ms: 60 }),
    "typing that starts as the keys arrive": beside({ t: 5350, ms: 300 }),
  },
  "same value": {
    "other text": recorded(input({ value: digest("Adam") })),
    "text the page changed afterwards": recorded(input(), input({ value: digest("ADA") })),
    "nothing typed": {
      ...logged(action({ args: { value: "  " } })),
      trace: recorded(input({ value: digest("") })).trace,
    },
  },
};
describe("masks typed text when one rule does not hold", () => {
  it("has a case for every rule", () => {
    expect(Object.keys(broken)).toEqual(Object.keys(TYPED_TEXT_RULES));
  });
  for (const [rule, cases] of Object.entries(broken))
    it.each(Object.entries(cases))(`${rule}: %s`, (_, e) => {
      expect(unmetRules(e)).toEqual([rule]);
      expect(typedTextProven(e)).toBe(false);
    });
  it("without a stage record equal to the action, no rule holds", () => {
    for (const stageActions of [
      [],
      [action({ target: { layer: "semantic", role: "textbox", name: "Nickname" } })],
      [action({ args: { value: "Ada", ref: "e2" } })],
      [action({ step: "other" })],
      [action({ ok: false })],
      [action({ ms: 90 })],
    ])
      expect(unmetRules(evidence({ stageActions }))).toEqual(Object.keys(TYPED_TEXT_RULES));
  });
  it("text only the page put in a field was not typed there", () => {
    expect(typedTextProven(recorded(input({ focused: false })))).toBe(false);
    expect(typedTextProven(recorded())).toBe(false);
  });
});

const index = {
  blocks: [
    [1, 2, 0, 1000],
    [3, 4, 2000, 3000],
    [5, 6, 4000, 5000],
  ].map(([first, last, start, end], i) => ({
    path: `${i}.ndjson.gz`,
    seq: { first, last },
    t: { first: start, last: end },
  })),
} as unknown as Pick<ReplayIndex, "blocks">;

it("counts a view as recorded from each start to the last event saved before the stop", () => {
  const event = (kind: "record_started" | "record_stopped", t: number, view = "web") =>
    ({ kind, by: "conductor", seq: 1, t, view, format: "rrweb", index: "x" }) as RunEvent;
  const sessions = (...events: RunEvent[]) => recordingSessions("web", index, events);
  expect(sessions()).toEqual([]);
  expect(sessions(event("record_stopped", 5100))).toEqual([]);
  expect(sessions(event("record_started", 0, "other"))).toEqual([]);
  // Stopped, or still running with a block to come: nothing vouches for the time after 5 s.
  for (const end of [[event("record_stopped", 5100)], [event("record_stopped", 9, "other")], []])
    expect(sessions(event("record_started", 10), ...end)).toEqual([{ start: 10, end: 5000 }]);
  expect(
    sessions(
      event("record_started", 0),
      event("record_stopped", 3100),
      event("record_started", 3900),
      event("record_stopped", 4500)
    )
  ).toEqual([
    { start: 0, end: 3000 },
    { start: 3900, end: 4500 },
  ]);
  // A session that saved nothing covers nothing.
  expect(sessions(event("record_started", 6000), event("record_stopped", 7000))).toEqual([]);
});

it("takes the manifest's word for events a recording lost", () => {
  type Missing = ReplayManifest["views"][number]["segments"][number]["missing"];
  const losses = (first: Missing, second: Missing = []) =>
    reportedLosses(
      {
        view: "web",
        index: "views/web/index.json",
        browser: "chromium",
        viewport: { width: 800, height: 600 },
        segments: [
          { document: "a", firstSeq: 1, lastSeq: 4, missing: first },
          { document: "b", firstSeq: 5, lastSeq: 6, missing: second },
        ],
      },
      index
    );
  expect(losses([])).toEqual([]);
  expect(losses(["canvas"])).toEqual([]);
  // Losing the tail costs only what came after the last event of that document.
  expect(losses(["unflushed-tail"])).toEqual([{ start: 3000, end: 4000 }]);
  expect(losses([], ["page-crash"])).toEqual([{ start: 5000, end: Infinity }]);
  // Anything else may have dropped events anywhere in it.
  for (const reason of ["resource-limit", "recording-failed", "cross-origin-iframe"] as const)
    expect(losses([reason, "unflushed-tail"])).toEqual([{ start: 0, end: 4000 }]);
});
