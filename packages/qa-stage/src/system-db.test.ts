import { expect, it, vi } from "vitest";
import { createClient } from "@libsql/client/http";
import { assertSelect, dbSurface, libsqlQuery } from "./system-db";

it.each([
  "WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT count(*) FROM c",
  'WITH "C"(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM "c" AS next) SELECT * FROM "C"',
  "WITH [C](x) AS (SELECT 1 UNION ALL SELECT x+1 FROM [c]) SELECT * FROM [C]",
  "WITH `C`(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM `c`) SELECT * FROM `C`",
  "WITH seed AS (SELECT 1), c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT * FROM c",
  "SELECT * FROM (WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT * FROM c)",
  "SELECT 1 WHERE 1 IN (WITH c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c) SELECT x FROM c)",
])("rejects self-referencing CTEs without RECURSIVE before any backend call: %s", async (sql) => {
  const query = vi.fn(async () => [{ x: 1 }]);
  const surface = dbSurface("staging", query);
  const signal = new AbortController().signal;
  await expect(surface.tools[0]!.execute({ sql }, { actor: "alice", signal })).rejects.toThrow(
    "Recursive queries are not allowed"
  );
  await expect(
    surface.expect!(
      { actor: "alice", condition: { type: "db.row", sql, equals: { x: 1 } } },
      { signal, emit: vi.fn() }
    )
  ).rejects.toThrow("Recursive queries are not allowed");
  expect(query).not.toHaveBeenCalled();
});

it.each([
  "WITH c AS (SELECT 1 AS c) SELECT c FROM c",
  "WITH c AS (SELECT * FROM other AS c) SELECT * FROM c",
  "WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT * FROM b",
  "SELECT * FROM (WITH c AS (SELECT 1 AS n) SELECT * FROM c)",
])("keeps nonrecursive CTEs available: %s", (sql) => {
  expect(() => assertSelect(sql)).not.toThrow();
});

it("conservatively rejects shadowed CTE names inside an enclosing CTE body", () => {
  expect(() =>
    assertSelect("WITH c AS (WITH c AS (SELECT 1 AS n) SELECT * FROM c) SELECT * FROM c")
  ).toThrow("Recursive queries are not allowed");
});

vi.mock("@libsql/client/http", () => ({ createClient: vi.fn() }));
it("matches real client integer shapes without losing large integers or converting TEXT", async () => {
  const close = vi.fn();
  vi.mocked(createClient).mockImplementation(
    (config) =>
      ({
        batch: vi.fn(async () => [
          {
            columns: ["n", "negative", "large", "text", "blob", "empty"],
            rows: [
              {
                n: config.intMode === "bigint" ? 2n : "2",
                negative: config.intMode === "bigint" ? -9007199254740991n : "-9007199254740991",
                large: config.intMode === "bigint" ? 9007199254740993n : "9007199254740993",
                text: "002",
                blob: Uint8Array.from([0, 255]).buffer,
                empty: null,
              },
            ],
          },
        ]),
        close,
      }) as unknown as ReturnType<typeof createClient>
  );
  const surface = dbSurface(
    "staging",
    libsqlQuery({ url: "libsql://fake.test", token: "fake-read-token" })
  );
  const result = await surface.expect!(
    {
      actor: "alice",
      condition: {
        type: "db.row",
        sql: "SELECT * FROM t",
        equals: {
          n: 2,
          negative: -9007199254740991,
          large: "9007199254740993",
          text: "002",
          blob: "AP8=",
          empty: null,
        },
      },
    },
    { signal: new AbortController().signal, emit: vi.fn() }
  );
  expect(result).toMatchObject({
    passed: true,
    evidence: { rows: [{ n: 2, large: "9007199254740993", text: "002", blob: "AP8=" }] },
  });
  expect(close).toHaveBeenCalledOnce();
});
it("executes the SELECT inside a backend-enforced read transaction and closes the client", async () => {
  const batch = vi.fn(async () => [{ columns: ["n"], rows: [{ n: 2 }] }]);
  const close = vi.fn();
  vi.mocked(createClient).mockReturnValue({ batch, close } as unknown as ReturnType<
    typeof createClient
  >);
  expect(
    await libsqlQuery({ url: "libsql://fake.test", token: "fake-read-token" })("SELECT 2 AS n")
  ).toEqual([{ n: 2 }]);
  expect(batch).toHaveBeenCalledWith(["SELECT 2 AS n"], "read");
  expect(close).toHaveBeenCalledOnce();
  batch.mockRejectedValueOnce(new Error("fake backend error"));
  await expect(
    libsqlQuery({ url: "libsql://fake.test", token: "fake-read-token" })("SELECT 2")
  ).rejects.toThrow();
  expect(close).toHaveBeenCalledTimes(2);
});

it("rejects excessive rows before reading their fields and still closes the client", async () => {
  const column = vi.fn(() => 1);
  const row = Object.defineProperty({}, "n", { get: column });
  const close = vi.fn();
  vi.mocked(createClient).mockReturnValue({
    batch: vi.fn(async () => [{ columns: ["n"], rows: Array.from({ length: 1001 }, () => row) }]),
    close,
  } as unknown as ReturnType<typeof createClient>);
  await expect(
    libsqlQuery({ url: "libsql://fake.test", token: "fake-token" })("SELECT n FROM t")
  ).rejects.toThrow("DB result exceeds 1000 rows; add LIMIT");
  expect(column).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});
