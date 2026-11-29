import { expect, it } from "vitest";
import { replaySecretsAllowed } from "./cached-replay";

it.each(["{{secrets.password}}", "prefix {{secrets.account.password-1}} suffix"])(
  "allows canonical data-entry secret references: %s",
  (value) => {
    expect(replaySecretsAllowed({ tool: "web_fill", args: { view: "web", value } })).toBe(true);
  }
);
it.each([
  "{{ secrets.password }}",
  "{{ secrets.password}}",
  "{{SECRETS.password}}",
  "{{Secrets.password}}",
  "{{secrets.{{secrets.password}}}}",
  "{{secrets.password",
])("rejects malformed or unsupported secret reference syntax: %s", (value) => {
  expect(replaySecretsAllowed({ tool: "web_fill", args: { view: "web", value } })).toBe(false);
  expect(replaySecretsAllowed({ tool: "web_goto", args: { url: value } })).toBe(false);
});
