import { expect, it } from "vitest";
import { inputBound } from "./input-bound";

it("counts UTF-8, opaque inline reasoning, each container and images inside function output", () => {
  const body = {
    input: [
      { type: "reasoning", encrypted_content: "界".repeat(1500) },
      { type: "function_call_output", output: [{ type: "input_image", image_url: "data:abcdef" }] },
    ],
  };
  const wire = JSON.stringify(body).replace("data:abcdef", "");
  // root, input array, reasoning item, function output item, output array, image block
  expect(inputBound(body, 4784)).toBe(Buffer.byteLength(wire) + 1024 + 6 * 32 + 4784);
});
it("counts ordinary tool parameters named id and file_id as text", () => {
  expect(() =>
    inputBound({
      tools: [{ input_schema: { properties: { file_id: { type: "string" } } } }],
      messages: [{ content: [{ type: "tool_use", input: { id: "42", file_id: "ok" } }] }],
    })
  ).not.toThrow();
  expect(() => inputBound({ input: [{ type: "item_reference", id: "42" }] })).toThrow(/references/);
});
