import { expect, it } from "vitest";
import { HookRegistry } from "./api.ts";

it("registers independent consumer hooks and rejects duplicate names", () => {
  const handler = async () => ({ vars: { ready: true } });
  const registry = new HookRegistry().register("fixture.ready", handler);
  expect(registry.get("fixture.ready")).toBe(handler);
  expect(registry.get("auth.sign-in")).toBeUndefined();
  expect(() => registry.register("fixture.ready", handler)).toThrow(
    "Duplicate hook name: fixture.ready"
  );
});
