import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { medianRunUsage, sumRunUsage, type RunUsage } from "@corvo/qa-engine";

export const DEFAULT_CONFIRM_ABOVE = { actions: 500, minutes: 30, usd: 5 };
export interface BudgetPrompt {
  output?: (line: string) => void;
  interactive?: boolean;
  confirm?: (message: string) => Promise<boolean>;
}
export async function confirmRunEstimate(
  options: BudgetPrompt & {
    flows: readonly string[];
    recentUsage?: (flow: string) => Promise<readonly RunUsage[]>;
    thresholds?: { actions?: number; minutes?: number; usd?: number };
    subscription: boolean;
    acceptEstimate?: boolean;
    attempts?: number;
  }
) {
  const output = options.output ?? console.log;
  const estimates: RunUsage[] = [];
  for (const flow of options.flows) {
    const estimate = medianRunUsage((await options.recentUsage?.(flow)) ?? []);
    if (!estimate) {
      output(`Estimate ${flow}: no measured history`);
      continue;
    }
    if (options.subscription) delete estimate.costUsd;
    estimates.push(estimate);
    output(
      `Estimate ${flow}: ${estimate.actions} actions, ${estimate.minutes.toFixed(2)} minutes, ${estimate.costUsd === undefined || estimate.costUnknown ? "Cost unknown" : `$${estimate.costUsd.toFixed(2)}`} (median of up to 5 runs)`
    );
  }
  const total = sumRunUsage(Array.from({ length: options.attempts ?? 1 }, () => estimates).flat());
  const limits = { ...DEFAULT_CONFIRM_ABOVE, ...options.thresholds };
  const exceeds =
    total.actions > limits.actions ||
    total.minutes > limits.minutes ||
    (!options.subscription && total.costUsd !== undefined && total.costUsd > limits.usd);
  if (!exceeds || options.acceptEstimate) return;
  const message = `Estimated batch including retries exceeds confirmation thresholds (${limits.actions} actions / ${limits.minutes} minutes / $${limits.usd}). Continue? [y/N] `;
  if (!(options.interactive ?? Boolean(stdin.isTTY && stdout.isTTY)))
    throw new Error(
      "Estimated batch exceeds confirmation thresholds; pass --accept-estimate in non-interactive mode"
    );
  const accepted = await (options.confirm ?? prompt)(message);
  if (!accepted) throw new Error("Run canceled before execution");
}
async function prompt(message: string) {
  const reader = createInterface({ input: stdin, output: stdout });
  try {
    return /^(y|yes)$/i.test((await reader.question(message)).trim());
  } finally {
    reader.close();
  }
}
