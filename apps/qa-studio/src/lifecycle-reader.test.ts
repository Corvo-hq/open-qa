import { Pool } from "pg";
import { expect, it, vi } from "vitest";
import { PgLifecycleReader, connectionConfig, lifecycleReader } from "./lifecycle-reader";

it("keeps loopback plaintext and requires verified TLS for remote hosts", () => {
  expect(connectionConfig("postgresql://qa:pw@127.0.0.1:5432/qa").ssl).toBe(false);
  expect(connectionConfig("postgresql://qa:pw@db.example.test/qa").ssl).toEqual({
    rejectUnauthorized: true,
  });
  expect(connectionConfig("postgresql://qa:pw@localhost/qa?sslmode=require")).toMatchObject({
    ssl: { rejectUnauthorized: true },
    connectionString: "postgresql://qa:pw@localhost/qa?sslmode=verify-full",
  });
  expect(connectionConfig("postgresql://qa:pw@db.example.test/qa?sslmode=disable").ssl).toBe(false);
});
it("rejects downgradable TLS modes and non-PostgreSQL URLs", () => {
  for (const url of [
    "postgresql://db.example.test/qa?sslmode=prefer",
    "postgresql://db.example.test/qa?ssl=true",
    "postgresql://db.example.test/qa?sslmode=disable&sslmode=require",
    "mysql://db.example.test/qa",
    "not a url",
  ])
    expect(() => connectionConfig(url)).toThrow();
});
it("has no reader without QA_DATABASE_URL and reuses one pool per URL", () => {
  expect(lifecycleReader("")).toBeUndefined();
  const url = "postgresql://qa:pw@127.0.0.1:1/qa";
  expect(lifecycleReader(url)).toBe(lifecycleReader(url));
});
it("waits before asking an unreachable database again", async () => {
  const query = vi.spyOn(Pool.prototype, "query");
  const reader = new PgLifecycleReader("postgresql://qa:pw@127.0.0.1:1/qa");
  await expect(reader.read("demo", ["home"])).rejects.toThrow();
  const calls = query.mock.calls.length;
  await expect(reader.read("demo", ["home"])).rejects.toThrow("recently unavailable");
  expect(query.mock.calls.length).toBe(calls);
  query.mockRestore();
});
