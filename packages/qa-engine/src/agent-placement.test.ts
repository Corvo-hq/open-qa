import { expect, it } from "vitest";
import { selectAgentPlacement } from "./agent-placement";

it.each([
  ["local-host", "cli", undefined, "host"],
  ["local-host", "cli", "host", "host"],
  ["e2b", "cli", undefined, "host"],
  ["e2b", "cli", "host", "host"],
  ["e2b", "cli", "stage", "stage"],
  ["e2b", "server", undefined, "stage"],
  ["e2b", "server", "stage", "stage"],
] as const)("selects %s/%s/%s", (stage, origin, requested, expected) => {
  expect(selectAgentPlacement({ stage, origin, requested, modelAccess: "env" })).toBe(expected);
});
it.each([
  { stage: "local-host", origin: "cli", requested: "stage", modelAccess: "env" },
  { stage: "e2b", origin: "server", requested: "host", modelAccess: "env" },
  { stage: "local-host", origin: "server", modelAccess: "env" },
  { stage: "e2b", origin: "cli", requested: "stage", modelAccess: "login" },
  { stage: "e2b", origin: "server", modelAccess: "login" },
] as const)("rejects incompatible placement %j", (input) => {
  expect(() => selectAgentPlacement(input)).toThrow();
});
