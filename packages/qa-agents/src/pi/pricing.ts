import { z } from "zod";
import type { AgentStartOptions } from "@corvo/qa-engine";

const rate = z.number().finite().nonnegative();
const pricesSchema = z
  .object({
    input_cost_per_token: rate,
    output_cost_per_token: rate,
    cache_read_input_token_cost: rate.nullish(),
    cache_creation_input_token_cost: rate.nullish(),
  })
  .passthrough();
type PiPrices = z.infer<typeof pricesSchema>;
export interface PiPriceSnapshot {
  alias?: PiPrices;
  deployments: { id: string; prices?: PiPrices }[];
}
const deploymentSchema = z.object({ id: z.string().min(1) });
const responseSchema = z.object({
  data: z.array(z.object({ model_name: z.string(), model_info: z.unknown() })).max(10_000),
});
const keys = [
  "input_cost_per_token",
  "output_cost_per_token",
  "cache_read_input_token_cost",
  "cache_creation_input_token_cost",
];

/** Snapshot the configured gateway's prices once per session, never a bundled catalog. */
export async function loadPiPrices(
  start: Pick<AgentStartOptions, "access" | "model">,
  signal?: AbortSignal
): Promise<PiPriceSnapshot | undefined> {
  const catalog = await loadPiPriceCatalog(start.access, signal);
  return catalog?.(start.model);
}

export async function loadPiPriceCatalog(
  access: AgentStartOptions["access"],
  signal?: AbortSignal
) {
  if (access?.mode !== "env") return;
  const { OPENAI_API_KEY: key, OPENAI_BASE_URL: base } = access.env;
  if (!key || !base) return;
  try {
    const response = await fetch(`${base.replace(/\/$/, "")}/model/info`, {
      headers: { Authorization: `Bearer ${key}` },
      redirect: "error",
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(2000)])
        : AbortSignal.timeout(2000),
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 8 * 1024 * 1024) return;
        chunks.push(value);
      }
    } finally {
      await reader.cancel();
      reader.releaseLock();
    }
    const parsed = responseSchema.safeParse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (!parsed.success) return;
    const models = parsed.data.data.map((model) => {
      const deployment = deploymentSchema.safeParse(model.model_info);
      return {
        name: model.model_name,
        id: deployment.success ? deployment.data.id : undefined,
        prices: parsePrices(model.model_info),
      };
    });
    const deployments = models.flatMap((model) =>
      model.id ? [{ id: model.id, prices: model.prices }] : []
    );
    return (name?: string): PiPriceSnapshot | undefined => {
      const aliases = models.filter((model) => model.name === name);
      const first = aliases[0]?.prices;
      const alias =
        first &&
        aliases.every(({ prices }) => prices && keys.every((key) => prices[key] === first[key]))
          ? first
          : undefined;
      return alias || deployments.length ? { alias, deployments } : undefined;
    };
  } catch {
    signal?.throwIfAborted();
    // Pricing failure must not leak credentials, response bodies or stop the QA session.
    return;
  }
}

function parsePrices(info: unknown): PiPrices | undefined {
  const parsed = pricesSchema.safeParse(info);
  if (!parsed.success) return;
  // Flat token usage cannot identify a tier, TTL, image or per-request surcharge.
  if (
    Object.entries(parsed.data).some(
      ([name, value]) =>
        !keys.includes(name) &&
        /cost_per_|_token_cost/.test(name) &&
        typeof value === "number" &&
        value > 0
    )
  )
    return;
  return parsed.data;
}

export function piMessageCost(
  snapshot: PiPriceSnapshot | undefined,
  usage: { input: number; output: number; cacheRead: number; cacheWrite: number },
  modelId?: string
): number | undefined {
  const matches = modelId
    ? snapshot?.deployments.filter((model) => model.id === modelId)
    : undefined;
  // A matched but unpriced deployment must not inherit another deployment's rates.
  const prices = matches?.length === 1 ? matches[0]!.prices : snapshot?.alias;
  if (
    !prices ||
    (usage.cacheRead > 0 && prices.cache_read_input_token_cost == null) ||
    (usage.cacheWrite > 0 && prices.cache_creation_input_token_cost == null)
  )
    return;
  // Pi's input already excludes cache reads/writes. Do not subtract them a second time.
  const cost =
    usage.input * prices.input_cost_per_token +
    usage.output * prices.output_cost_per_token +
    usage.cacheRead * (prices.cache_read_input_token_cost ?? 0) +
    usage.cacheWrite * (prices.cache_creation_input_token_cost ?? 0);
  return Number.isFinite(cost) ? cost : undefined;
}
