import { createClient } from "@libsql/client/http";
import parse from "sqlite-parser";
import { z } from "zod";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import type { SurfaceAdapter } from "./surface-adapter";
import {
  checked,
  conditionContext,
  equal,
  invalidSystemExpectation,
  requestSignal,
  systemOutput,
  SystemReadError,
} from "./system-common";

const input = z.strictObject({ sql: z.string().min(1).max(16000) });
const astSchema = z.object({
  type: z.literal("statement"),
  variant: z.literal("list"),
  statement: z.array(z.record(z.string(), z.unknown())).length(1),
});
const safeFunctions = new Set([
  "count",
  "sum",
  "avg",
  "min",
  "max",
  "total",
  "coalesce",
  "ifnull",
  "nullif",
  "lower",
  "upper",
  "length",
  "substr",
  "substring",
  "trim",
  "round",
  "abs",
  "date",
  "datetime",
  "strftime",
  "json_extract",
  "json_array_length",
  "json_valid",
  "group_concat",
  "hex",
  "typeof",
]);

export function assertSelect(sql: string): void {
  input.parse({ sql });
  const ast = astSchema.parse(parse(sql));
  const visit = (node: unknown, ctes: readonly string[] = []): void => {
    if (node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach((child) => visit(child, ctes));
      return;
    }
    const item = node as Record<string, unknown>;
    if (item.type === "statement" && !["select", "compound"].includes(String(item.variant)))
      throw new Error("Only SELECT statements are allowed");
    if (item.type === "expression" && item.variant === "recursive")
      throw new Error("Recursive queries are not allowed");
    if (
      item.type === "identifier" &&
      item.variant === "table" &&
      typeof item.name === "string" &&
      ctes.includes(item.name.toLowerCase())
    )
      throw new Error("Recursive queries are not allowed");
    if (item.type === "expression" && item.variant === "common") {
      const { name } = z.object({ name: z.string() }).parse(item.target);
      visit(item.expression, [...ctes, name.toLowerCase()]);
      return;
    }
    if (item.type === "function") {
      const name = z.object({ name: z.string() }).parse(item.name).name;
      if (!safeFunctions.has(name.toLowerCase())) throw new Error("SQL function is not allowed");
    }
    Object.values(item).forEach((child) => visit(child, ctes));
  };
  visit(ast.statement[0]);
}

export type DbQuery = (sql: string, signal?: AbortSignal) => Promise<JsonObject[]>;
export function libsqlQuery(config: { url: string; token: string }): DbQuery {
  return async (sql, signal) => {
    const client = createClient({
      url: config.url,
      authToken: config.token,
      intMode: "bigint",
      fetch: (request: Parameters<typeof fetch>[0], init?: RequestInit) =>
        fetch(request, { ...init, signal: requestSignal(signal) }),
    });
    try {
      const [result] = await client.batch([sql], "read");
      if (result!.rows.length > 1000) throw new SystemReadError("row_limit");
      return result!.rows.map((row) =>
        Object.fromEntries(
          result!.columns.map((column) => {
            const value = row[column];
            return [
              column,
              typeof value === "bigint"
                ? value >= BigInt(Number.MIN_SAFE_INTEGER) &&
                  value <= BigInt(Number.MAX_SAFE_INTEGER)
                  ? Number(value)
                  : value.toString()
                : value instanceof ArrayBuffer
                  ? Buffer.from(value).toString("base64")
                  : value,
            ];
          })
        )
      ) as JsonObject[];
    } finally {
      client.close();
    }
  };
}
export function dbSurface(target: "dev" | "staging" | "prod", query: DbQuery): SurfaceAdapter {
  const read = async (sql: string, signal?: AbortSignal) => {
    if (target === "prod") throw new Error("DB surface is unavailable on prod");
    assertSelect(sql);
    signal?.throwIfAborted();
    const rows = await query(sql, signal);
    return { rows, total: rows.length };
  };
  return {
    name: "db",
    tools: [
      {
        name: "db_query",
        description: "Read staging data using a single SELECT",
        scope: "actor",
        inputSchema: input,
        execute: async ({ sql }, context) => systemOutput(await read(String(sql), context.signal)),
      },
    ],
    expect: async (request, context) => {
      const parsed = z
        .strictObject({
          ...conditionContext,
          type: z.enum(["db.row", "db.count"]),
          sql: input.shape.sql,
          equals: z.union([z.number().int().nonnegative(), z.record(z.string(), z.json())]),
        })
        .safeParse(request.condition);
      if (!parsed.success) return invalidSystemExpectation();
      const { rows, total } = await read(parsed.data.sql, context.signal);
      const expected = parsed.data.equals;
      const passed =
        typeof expected === "number"
          ? total === expected
          : rows.some((row) =>
              Object.entries(expected).every(([key, value]) => equal(row[key], value))
            );
      return checked(passed, { rows, total });
    },
  };
}
