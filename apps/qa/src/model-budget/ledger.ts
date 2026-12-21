import { loadPiPrices } from "@corvo/qa-agents";
import type { ModelAccess } from "@corvo/qa-engine";
import { z } from "zod";

const tokens = z.number().int().positive();
const rate = z
  .number()
  .nonnegative()
  .transform((n) => n * 1e9)
  .pipe(z.number().int().nonnegative());
const tariffSchema = z.strictObject({
  provider: z.enum(["openai", "anthropic"]),
  model: z.string().min(1),
  max_input_tokens: tokens,
  max_output_tokens: tokens,
  input_cost_per_token: rate,
  output_cost_per_token: rate,
  cache_read_input_token_cost: rate,
  cache_creation_input_token_cost: rate,
});
export type Tariff = z.infer<typeof tariffSchema>;
const gatewayTariff = tariffSchema
  .pick({ model: true, max_input_tokens: true, max_output_tokens: true })
  .extend({ provider: z.literal("openai"), pricing: z.literal("gateway") });
type PriceEntry = Tariff | z.infer<typeof gatewayTariff>;
export function tariffs(raw?: string): PriceEntry[] {
  try {
    return z
      .array(z.union([tariffSchema, gatewayTariff]))
      .min(1)
      .parse(JSON.parse(raw ?? ""));
  } catch {
    throw new Error(
      "Configure QA_BUDGET_PRICES with fixed model rates and provider token limits (see flow-schema.md)."
    );
  }
}

export async function resolveTariffs(entries: PriceEntry[], access: ModelAccess, provider: string) {
  return Promise.all(
    entries
      .filter((entry) => entry.provider === provider)
      .map(async (entry) => {
        if (!("pricing" in entry)) return entry;
        const snapshot = await loadPiPrices({ model: entry.model, access });
        const rates = snapshot?.alias;
        const parsed = tariffSchema.safeParse({
          provider,
          model: entry.model,
          max_input_tokens: entry.max_input_tokens,
          max_output_tokens: entry.max_output_tokens,
          input_cost_per_token: rates?.input_cost_per_token,
          output_cost_per_token: rates?.output_cost_per_token,
          cache_read_input_token_cost: rates?.cache_read_input_token_cost,
          cache_creation_input_token_cost: rates?.cache_creation_input_token_cost,
        });
        if (!parsed.success)
          throw new Error(
            "Gateway did not provide unambiguous flat model prices. Configure explicit rates in QA_BUDGET_PRICES."
          );
        return parsed.data;
      })
  );
}

export class BudgetError extends Error {}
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

  reserve(price: Tariff, requested: number) {
    const input =
      BigInt(price.max_input_tokens) *
      BigInt(
        Math.max(
          price.input_cost_per_token,
          price.cache_read_input_token_cost,
          price.cache_creation_input_token_cost
        )
      );
    const output = BigInt(price.output_cost_per_token);
    const available = this.limit - this.spent - this.held - input;
    const wanted = Math.min(requested, price.max_output_tokens);
    const allowed =
      available < 0n ? 0 : output === 0n ? wanted : Math.min(wanted, Number(available / output));
    if (allowed < 1) {
      this.blocked++;
      throw new BudgetError("Attempt USD budget cannot cover input and one output token");
    }
    const amount = input + output * BigInt(allowed);
    this.held += amount;
    let settled = false;
    return {
      allowed,
      settle: (cost: bigint) => {
        if (settled) return;
        settled = true;
        this.held -= amount;
        this.spent += cost;
      },
    };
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
