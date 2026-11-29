import { expect, it, vi } from "vitest";

vi.mock("pg", () => {
  throw new Error("Credential resolver must not load PostgreSQL");
});
vi.mock("drizzle-orm/node-postgres", () => {
  throw new Error("Credential resolver must not load Drizzle");
});

it("imports the credential entry point without PostgreSQL dependencies", async () => {
  const entry = await import("@corvo/qa/credentials");
  expect(entry.SecretManagerCredentialResolver).toBeTypeOf("function");
});
