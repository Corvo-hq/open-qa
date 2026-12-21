import { expect, it } from "vitest";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { actionCaption, actionLabel, MASKED_TEXT, replayActions } from "./actions";

type ActionEvent = Extract<RunEvent, { kind: "action" }>;
const event = (tool: string, args: ActionEvent["args"], fields: Partial<ActionEvent> = {}) =>
  ({
    seq: 1,
    t: 1000,
    kind: "action",
    by: "agent",
    actor: "a",
    view: "web",
    tool,
    args,
    ok: true,
    ms: 100,
    ...fields,
  }) as ActionEvent;
const textbox = (name: string) => ({
  target: { layer: "semantic" as const, role: "textbox", name },
});

it("labels every action kind", () => {
  expect(actionLabel(event("web_click", { ref: "e1" }))).toBe("Click");
  expect(actionLabel(event("screen_click", { x: 1, y: 2 }))).toBe("Click");
  expect(actionLabel(event("screen_double_click", { x: 1, y: 2 }))).toBe("Double click");
  expect(actionLabel(event("web_fill", { value: "Ada Lovelace" }))).toBe('Type "Ada Lovelace"');
  expect(actionLabel(event("screen_type", { text: "hello" }))).toBe('Type "hello"');
  expect(actionLabel(event("web_press", { key: "Enter" }))).toBe("Press Enter");
  expect(actionLabel(event("screen_key", { key: "Tab" }))).toBe("Press Tab");
  expect(actionLabel(event("web_select", { values: ["Taipei", "Tokyo"] }))).toBe(
    'Select "Taipei, Tokyo"'
  );
  expect(actionLabel(event("web_scroll", { deltaY: 800 }))).toBe("Scroll ↓");
  expect(actionLabel(event("screen_scroll", { x: 0, y: 0, deltaY: -800 }))).toBe("Scroll ↑");
  expect(actionLabel(event("web_scroll", { deltaX: 900, deltaY: 10 }))).toBe("Scroll →");
  expect(actionLabel(event("screen_drag", { from: [0, 0], to: [5, 5] }))).toBe("Drag");
  expect(actionLabel(event("web_goto", { url: "https://shop.test/cart/items?id=1#x" }))).toBe(
    "Go to /cart/items"
  );
  expect(actionLabel(event("web_click", {}, { ok: false }))).toBe("Click (failed)");
  expect(actionLabel(event("web_fill", { value: "x".repeat(80) }))).toBe(
    `Type "${"x".repeat(31)}…"`
  );
});

it("masks typed secrets with the run redaction rules", () => {
  // The stage logs *** for configured secret values and {{secrets.*}} references.
  expect(actionLabel(event("web_fill", { value: "***" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(actionLabel(event("web_fill", { value: "user-***-x" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(actionLabel(event("screen_type", { text: "{{secrets.API_KEY}}" }))).toBe(
    `Type "${MASKED_TEXT}"`
  );
  // Studio redacts password=, token: … assignments in all run text.
  expect(actionLabel(event("web_fill", { value: "token: abc123" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(actionLabel(event("web_fill", { value: "PASSWORD=hunter2" }))).toBe(
    `Type "${MASKED_TEXT}"`
  );
  // Password, code and key fields never show their contents.
  for (const name of ["Password", "密碼", "One-time code", "API key", "Card number", "PIN"])
    expect(actionLabel(event("web_fill", { value: "visible" }, textbox(name)))).toBe(
      `Type "${MASKED_TEXT}"`
    );
  expect(actionLabel(event("web_select", { values: ["***"] }, textbox("Country")))).toBe(
    `Select "${MASKED_TEXT}"`
  );
  expect(actionLabel(event("web_fill", { value: "Ada" }, textbox("Name")))).toBe('Type "Ada"');
  expect(actionLabel(event("web_wait_for", { text: "{{secrets.TOKEN}}" }))).toBe(
    `Wait for "${MASKED_TEXT}"`
  );
  // The caller's sanitizer still applies to visible text.
  expect(
    actionLabel(event("web_fill", { value: "see https://x.test/a?q=1" }), (t) =>
      t.replace(/\?\S*/, "")
    )
  ).toBe('Type "see https://x.test/a"');
});

it("projects browser actions with run time, points and evidence flags", () => {
  const actions = replayActions(
    [
      event("view_snapshot", {}),
      event(
        "web_click",
        { ref: "e1" },
        {
          seq: 4,
          t: 2000,
          ms: 300,
          step: "s1",
          target: { layer: "semantic", role: "button", name: "儲存", point: { x: 40, y: 50 } },
          beforeShot: "shots/a.png",
          shot: "shots/b.png",
          changed: true,
        }
      ),
      event(
        "screen_drag",
        { from: [0, 0], to: [100, 100] },
        {
          seq: 5,
          target: {
            layer: "pixel",
            x: 10,
            y: 20,
            viewport: { width: 1000, height: 500 },
            image: { width: 500, height: 250 },
            end: { x: 50, y: 60, crop: "c" },
          },
        }
      ),
      event(
        "web_goto",
        { url: "https://x.test/" },
        { seq: 6, target: { layer: "semantic", role: "document", name: "https://x.test/" } }
      ),
    ],
    (t) => t
  );
  expect(actions.map((a) => a.seq)).toEqual([4, 5, 6]);
  expect(actions[0]).toMatchObject({
    start: 1700,
    end: 2000,
    kind: "click",
    point: { x: 40, y: 50 },
    role: "button",
    name: "儲存",
    before: true,
    after: true,
    changed: true,
    step: "s1",
  });
  expect(actions[1]).toMatchObject({
    kind: "drag",
    point: { x: 20, y: 40 },
    to: { x: 100, y: 120 },
  });
  expect(actions[2]).toMatchObject({
    kind: "goto",
    point: null,
    role: null,
    name: null,
    label: "Go to /",
  });
});

it("names the element an action touched in captions", () => {
  const base = { ok: true, name: "Reserve", kind: "click" as const, label: "Click" };
  expect(actionCaption(base)).toBe("Click “Reserve”");
  expect(actionCaption({ ...base, name: null })).toBe("Click");
  expect(actionCaption({ ...base, ok: false, label: "Click (failed)" })).toBe(
    "Click “Reserve” (failed)"
  );
  expect(
    actionCaption({ ...base, kind: "type", label: `Type "${MASKED_TEXT}"`, name: "Password" })
  ).toBe(`Type "${MASKED_TEXT}" in “Password”`);
});
