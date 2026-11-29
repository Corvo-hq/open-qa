import { describe, expect, it } from "vitest";
import { parseUniqueJson } from "./unique-json";

describe("JSON without duplicate object keys", () => {
  it.each([
    '{"pass":false,"pass":true}',
    '{"pass":false,"p\\u0061ss":true}',
    '{"a":[{"nonce":"old","nonce":"new"}]}',
    '{"a":{"x":1,"x":2}}',
    '{"a\\"b":1,"a\\u0022b":2}',
    '{"__proto__":null,"__proto__":{}}',
  ])("rejects duplicate decoded keys within the same object: %s", (text) => {
    expect(() => parseUniqueJson(text)).toThrow("Duplicate JSON key");
  });
  it.each([
    '{"a":{"x":1},"b":{"x":2}}',
    '[{"pass":true},{"pass":false}]',
    '{"a":"{\\"pass\\":false,\\"pass\\":true}","b":"[ ] :"}',
    '{"a\\"b":1,"a\\\\b":2}',
    '{"a":0,"a ":1}',
  ])("allows separate scopes and punctuation inside strings: %s", (text) => {
    expect(parseUniqueJson(text)).toEqual(JSON.parse(text));
  });
  it.each(['{"a":}', '{"a":1} trailing', '{"a":"unterminated}', "NaN"])(
    "still rejects malformed JSON: %s",
    (text) => expect(() => parseUniqueJson(text)).toThrow()
  );
});
