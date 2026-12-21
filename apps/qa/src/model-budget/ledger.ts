import type { loadPiPriceCatalog } from "@corvo/qa-agents";
import { modelIdSchema } from "@corvo/qa-engine/model-settings";
import { z } from "zod";

const tokens = z.number().int().positive();
const rate = z
  .number()
  .nonnegative()
  .max(0.001, "Use USD per token (divide the per-million price by 1,000,000)")
  .transform((n) => n * 1e9)
  .refine((n) => Math.abs(n - Math.round(n)) <= 4 * Number.EPSILON * n, "Use nanodollar precision")
  .transform(Math.round)
  .pipe(z.number().int().nonnegative());
const tariffSchema = z.strictObject({
  provider: z.enum(["openai", "anthropic"]),
  model: modelIdSchema,
  max_input_tokens: tokens,
  max_output_tokens: tokens,
  max_image_tokens: tokens.optional(),
  input_cost_per_token: rate,
  output_cost_per_token: rate,
  cache_read_input_token_cost: rate,
  cache_creation_input_token_cost: rate,
});
export type Tariff = z.infer<typeof tariffSchema>;
const gatewayTariff = tariffSchema
  .pick({ model: true, max_input_tokens: true, max_output_tokens: true, max_image_tokens: true })
  .extend({ provider: z.literal("openai"), pricing: z.literal("gateway") });
type PriceEntry = Tariff | z.infer<typeof gatewayTariff>;
export function tariffs(raw?: string): PriceEntry[] {
  if (!raw) throw new Error("Missing QA_BUDGET_PRICES");
  let rows: unknown;
  try {
    rows = JSON.parse(raw);
  } catch {
    throw new Error("QA_BUDGET_PRICES must be valid JSON");
  }
  if (!Array.isArray(rows) || !rows.length)
    throw new Error("QA_BUDGET_PRICES must be a non-empty array");
  return rows.map((row, index) => {
    const schema = row?.pricing === "gateway" ? gatewayTariff : tariffSchema;
    const parsed = schema.safeParse(row);
    if (!parsed.success) {
      const issues = parsed.error.issues.map((issue) => {
        if (issue.code === "unrecognized_keys")
          return (
            "unexpected field " +
            issue.keys.map((k) => (/^[a-z_]{1,48}$/.test(k) ? k : "(invalid name)")).join(", ")
          );
        return [issue.path.join("."), issue.message].filter(Boolean).join(" ");
      });
      throw new Error(`QA_BUDGET_PRICES[${index}]: ${issues.join(", ")}`);
    }
    return parsed.data;
  });
}

export function resolveTariffs(
  entries: PriceEntry[],
  catalog?: Awaited<ReturnType<typeof loadPiPriceCatalog>>
) {
  return entries.map((entry) => {
    if (!("pricing" in entry)) return entry;
    const rates = catalog?.(entry.model)?.alias;
    const parsed = tariffSchema.safeParse({
      provider: entry.provider,
      model: entry.model,
      max_input_tokens: entry.max_input_tokens,
      max_output_tokens: entry.max_output_tokens,
      max_image_tokens: entry.max_image_tokens,
      input_cost_per_token: rates?.input_cost_per_token,
      output_cost_per_token: rates?.output_cost_per_token,
      cache_read_input_token_cost: rates?.cache_read_input_token_cost,
      cache_creation_input_token_cost: rates?.cache_creation_input_token_cost,
    });
    if (!parsed.success)
      throw new Error(
        `Gateway did not provide unambiguous flat model prices for ${entry.model}. Configure explicit rates in QA_BUDGET_PRICES.`
      );
    return parsed.data;
  });
}

export class BudgetError extends Error {}
export class BudgetConfigurationError extends Error {}
export class AttemptLedger {
  private readonly limit: bigint;
  private spent = 0n;
  private held = 0n;
  private blocked = 0;
  constructor(readonly limitUsd: number) {
    const nano = Math.floor(limitUsd * 1e9);
    if (!Number.isSafeInteger(nano) || nano < 0) throw new Error("Unsupported USD budget");
    this.limit = BigInt(nano);
  }

  private pending = 0n;
  private readonly waiters = new Set<() => void>();

  async reserve(
    price: Tariff,
    requested: number,
    inputTokens: number,
    minimum: number,
    signal: AbortSignal
  ) {
    const input =
      BigInt(inputTokens) *
      BigInt(
        Math.max(
          price.input_cost_per_token,
          price.cache_read_input_token_cost,
          price.cache_creation_input_token_cost
        )
      );
    const output = BigInt(price.output_cost_per_token);
    const wanted = Math.min(requested, price.max_output_tokens);
    if (minimum > wanted)
      throw new BudgetConfigurationError(
        "The thinking budget requires a larger max_output_tokens and request output limit"
      );
    const required = input + output * BigInt(minimum);
    while (true) {
      signal.throwIfAborted();
      const balance = this.limit - this.spent - this.held;
      if (balance + this.pending < required) {
        this.blocked++;
        throw new BudgetError(
          "Attempt USD budget cannot cover input and minimum output (including thinking)"
        );
      }
      if (balance >= required) {
        const allowed =
          output === 0n
            ? wanted
            : Math.min(
                wanted,
                Math.max(minimum, Number(this.limit / 4n / output)),
                Number((balance - input) / output)
              );
        const amount = input + output * BigInt(allowed);
        this.held += amount;
        this.pending += amount;
        let active = true;
        const finish = (cost?: bigint) => {
          if (!active) return;
          active = false;
          this.pending -= amount;
          if (cost !== undefined) {
            this.held -= amount;
            this.spent += cost;
          }
          for (const wake of this.waiters) wake();
        };
        return { allowed, settle: (cost: bigint) => finish(cost), unknown: () => finish() };
      }
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal.removeEventListener("abort", abort);
          resolve();
        };
        const abort = () => {
          this.waiters.delete(wake);
          reject(signal.reason);
        };
        this.waiters.add(wake);
        signal.addEventListener("abort", abort, { once: true });
      });
    }
  }

  snapshot() {
    return {
      limitUsd: this.limitUsd,
      spentUsd: Number(this.spent) / 1e9,
      reservedUsd: Number(this.held) / 1e9,
      blockedRequests: this.blocked,
    };
  }
}
