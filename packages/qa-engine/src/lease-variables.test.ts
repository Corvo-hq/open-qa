import { expect, it } from "vitest";
import type { Lease } from "./ports";
import { credentialSecrets, leaseVariables, runMarker } from "./lease-variables";

it("collects short explicit credentials but requires eight characters for unknown resource fields", () => {
  expect(
    credentialSecrets({
      email: "public@example.test",
      token: "x",
      password: "p",
      flags: ["text", "agent", "pass"],
      custom: "fake-private-value",
      nested: { refreshToken: "abc", email: "private@example.test" },
      auth: { values: ["a", "b"] },
    })
  ).toEqual(["x", "p", "fake-private-value", "abc", "private@example.test", "a", "b"]);
});

it("isolates actors and keeps credentials out of instructions while sharing flow identities", () => {
  const lease: Lease = {
    id: "lease",
    runId: "run",
    actor: "alice",
    resources: {},
    allocations: [
      {
        actor: "$flow",
        kind: "telegram-group",
        resource: "group-1",
        value: { chatId: "fake-group", token: "private-group-token" },
      },
      {
        actor: "alice",
        kind: "app-user",
        resource: "qa-3",
        value: {
          email: "alice@example.test",
          workspace: "alice-workspace",
          password: "private-password",
        },
      },
      { actor: "bob", kind: "app-user", resource: "qa-4", value: { email: "bob@example.test" } },
    ],
  };
  const variables = leaseVariables(lease, undefined, "alice");
  expect(variables).toMatchObject({
    appUser: "alice@example.test",
    "app-user": { workspace: "alice-workspace" },
    telegram: { group: "fake-group" },
  });
  expect(JSON.stringify(variables)).not.toMatch(/private-|bob@example/);
});

it("keeps markers stable per run and distinct between retry identities", () => {
  expect(runMarker("run-1")).toMatch(/^qa-[a-f0-9]{16}$/);
  expect(runMarker("run-1")).toBe(runMarker("run-1"));
  expect(runMarker("run-1")).not.toBe(runMarker("run-2"));
});
