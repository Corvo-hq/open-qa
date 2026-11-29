import { expect, it } from "vitest";
import { parseRunEvent } from "./events";

it.each([
  [
    {
      seq: 1,
      t: 0,
      kind: "network",
      by: "system",
      view: "web",
      url: "private-value\nsecret",
      method: "GET",
      ms: 0,
    },
    "Stage event (network): invalid field url",
  ],
  [{ kind: "private-value\nsecret" }, "Stage event: invalid field kind"],
  [
    {
      seq: 1,
      t: 0,
      kind: "action",
      by: "agent",
      tool: "read",
      args: { "private-value": undefined },
      ok: true,
      ms: 0,
    },
    "Stage event (action): invalid field args",
  ],
  [
    { seq: 1, t: 0, kind: "page_crash", by: "system", view: "web", "private-value": "secret" },
    "Stage event (page_crash): invalid field event",
  ],
])("reports schema-owned names without payload values", (value, message) => {
  expect(() => parseRunEvent(value, "Stage event")).toThrow(new Error(message));
});
