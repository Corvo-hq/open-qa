import { expect, it } from "vitest";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import { actionCaption, actionLabel, MASKED_TEXT, replayActions, sensitiveField } from "./actions";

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
  const shown = (e: ActionEvent) => actionLabel(e, undefined, true);
  expect(shown(event("web_fill", { value: "Ada Lovelace" }))).toBe('Type "Ada Lovelace"');
  expect(shown(event("screen_type", { text: "hello" }))).toBe('Type "hello"');
  expect(actionLabel(event("web_press", { key: "Enter" }))).toBe("Press Enter");
  expect(actionLabel(event("screen_key", { key: "Tab" }))).toBe("Press Tab");
  expect(actionLabel(event("web_press", { key: "Shift+F10" }))).toBe("Press Shift+F10");
  for (const key of ["Control+a", "Control+Shift+Z", "Meta+Enter", "Alt+ArrowLeft", "Control++"])
    expect(actionLabel(event("web_press", { key }))).toBe(`Press ${key}`);
  // Known names go through the caller's redaction like any other text.
  expect(actionLabel(event("web_press", { key: "Enter" }), () => "[redacted]")).toBe(
    "Press [redacted]"
  );
  // The whole text has to be known, not just how it starts.
  for (const key of ["Control+token=abc", "Control+ab", "Enter hunter2", "Meta+", "F99", "a+Tab"])
    expect(actionLabel(event("web_press", { key }, { ok: false }))).toBe(
      `Press ${MASKED_TEXT} (failed)`
    );
  // A key that types a character may be part of a secret entered one key at a time.
  for (const key of ["4", "a", "Shift+A", "Digit4", "Numpad4", "KeyA", "Shift+Digit4", " ", "é"])
    expect(actionLabel(event("web_press", { key }))).toBe(`Press ${MASKED_TEXT}`);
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
  expect(shown(event("web_fill", { value: "x".repeat(80) }))).toBe(`Type "${"x".repeat(31)}…"`);
});

it("masks typed secrets with the run redaction rules", () => {
  const shown = (e: ActionEvent, sanitize?: (t: string) => string) =>
    actionLabel(e, sanitize, true);
  // The stage logs *** for configured secret values and {{secrets.*}} references.
  expect(shown(event("web_fill", { value: "***" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(shown(event("web_fill", { value: "user-***-x" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(shown(event("screen_type", { text: "{{secrets.API_KEY}}" }))).toBe(
    `Type "${MASKED_TEXT}"`
  );
  // Studio redacts password=, token: … assignments in all run text.
  expect(shown(event("web_fill", { value: "token: abc123" }))).toBe(`Type "${MASKED_TEXT}"`);
  expect(shown(event("web_fill", { value: "PASSWORD=hunter2" }))).toBe(`Type "${MASKED_TEXT}"`);
  // Password, code and key fields never show their contents.
  for (const name of ["Password", "密碼", "One-time code", "API key", "Card number", "PIN"])
    expect(shown(event("web_fill", { value: "visible" }, textbox(name)))).toBe(
      `Type "${MASKED_TEXT}"`
    );
  expect(shown(event("web_select", { values: ["***"] }, textbox("Country")))).toBe(
    `Select "${MASKED_TEXT}"`
  );
  expect(shown(event("web_fill", { value: "Ada" }, textbox("Name")))).toBe('Type "Ada"');
  expect(shown(event("web_wait_for", { text: "{{secrets.TOKEN}}" }))).toBe(
    `Wait for "${MASKED_TEXT}"`
  );
  // The conductor's redactor writes [redacted] for registered secrets.
  expect(shown(event("web_fill", { value: "pin [redacted]" }))).toBe(`Type "${MASKED_TEXT}"`);
  // Text the caller's redaction would change is a secret, so none of it is shown.
  expect(
    shown(event("web_fill", { value: "see https://x.test/a?q=1" }), (t) => t.replace(/\?\S*/, ""))
  ).toBe(`Type "${MASKED_TEXT}"`);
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
          beforeShotMasked: true,
          shotMasked: false,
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
    beforeShotMasked: true,
    shotMasked: false,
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

it("masks typed text the recording did not show in a plain field", () => {
  // A native password field named "Code": nothing in the log says it is sensitive.
  const code = event("web_fill", { value: "482913" }, { seq: 7, ...textbox("Code") });
  // Keys sent without a semantic target: the destination is unknown.
  const keys = event("screen_type", { text: "hunter2" }, { seq: 8 });
  const name = event("web_fill", { value: "Ada" }, { seq: 9, ...textbox("Name") });
  expect(actionLabel(code)).toBe(`Type "${MASKED_TEXT}"`);
  expect(actionLabel(keys)).toBe(`Type "${MASKED_TEXT}"`);
  const labels = replayActions([code, keys, name], undefined, new Set([9])).map((a) => a.label);
  expect(labels).toEqual([`Type "${MASKED_TEXT}"`, `Type "${MASKED_TEXT}"`, 'Type "Ada"']);
  // Even when shown in a plain field, a sensitive name or a secret value stays masked.
  expect(
    actionLabel(event("web_fill", { value: "Ada" }, textbox("Password")), undefined, true)
  ).toBe(`Type "${MASKED_TEXT}"`);
});

it("knows password, code, key and card fields by their attributes", () => {
  for (const attributes of [
    { type: "password", name: "code" },
    { type: "text", "data-rr-is-password": "true" },
    { type: "text", autocomplete: "one-time-code" },
    { autocomplete: "section-a cc-number" },
    { name: "user_password" },
    { name: "cardNumber" },
    { id: "otp_code" },
    { id: "loginPin" },
    { name: "card[cvv2]" },
    { "aria-label": "Verification code" },
    { placeholder: "API key" },
    { placeholder: "Enter the code we sent you" },
    { name: "verify_code" },
    { "aria-label": "验证码" },
    { "aria-label": "Reply to ***" },
  ])
    expect([attributes, sensitiveField(attributes)]).toEqual([attributes, true]);
  for (const attributes of [
    {},
    { type: "email", name: "email", autocomplete: "email" },
    { name: "shippingAddress", id: "shipping-address" },
    { name: "postcode", placeholder: "Barcode" },
    { name: null, id: { nested: "password" } },
  ])
    expect([attributes, sensitiveField(attributes)]).toEqual([attributes, false]);
});
