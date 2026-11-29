import { describe, expect, it, vi } from "vitest";
import { medianRunUsage, sumRunUsage } from "@corvo/qa-engine";
import { confirmRunEstimate } from "./budget-confirmation";
const sample = (n: number) => ({
  inputTokens: n,
  outputTokens: n,
  actions: n,
  minutes: n,
  e2bMinutes: n,
  costUsd: n,
});
describe("run estimates", () => {
  it("warns when history contains only a known subtotal", async () => {
    const output = vi.fn();
    await confirmRunEstimate({
      flows: ["f"],
      recentUsage: async () => [{ ...sample(1), costUnknown: true }],
      subscription: false,
      output,
    });
    expect(output.mock.calls.flat().join(" ")).toContain("Cost unknown");
  });
  it("uses only the newest five, tolerates outliers and sums measured runs", () => {
    expect(medianRunUsage([5, 1000, 1, 3, 2, 9999].map(sample))).toEqual(sample(3));
    expect(medianRunUsage([])).toBeUndefined();
    expect(sumRunUsage([sample(1), sample(2)])).toEqual({ ...sample(3), costUnavailableRuns: 0 });
    expect(medianRunUsage([sample(2), sample(3)])).toMatchObject({ actions: 3, costUsd: 2.5 });
  });
  it("requires explicit noninteractive consent before expensive work", async () => {
    const options = {
      flows: ["f"],
      recentUsage: async () => [sample(6)],
      subscription: false,
      interactive: false,
      output: vi.fn(),
    };
    await expect(confirmRunEstimate(options)).rejects.toThrow("--accept-estimate");
    await expect(confirmRunEstimate({ ...options, acceptEstimate: true })).resolves.toBeUndefined();
  });
  it("prompts once for the batch including retries, and defaults to cancellation", async () => {
    const confirm = vi.fn(async () => false);
    const options = {
      flows: ["f", "g"],
      recentUsage: async () => [sample(2)],
      subscription: false,
      interactive: true,
      confirm,
      output: vi.fn(),
      attempts: 2,
    };
    await expect(confirmRunEstimate(options)).rejects.toThrow("canceled before execution");
    expect(confirm).toHaveBeenCalledOnce();
    confirm.mockResolvedValue(true);
    await expect(confirmRunEstimate(options)).resolves.toBeUndefined();
  });
  it("ignores dollars for subscription and explains missing history", async () => {
    const output = vi.fn();
    const confirm = vi.fn();
    await confirmRunEstimate({
      flows: ["f", "empty"],
      recentUsage: async (flow) => (flow === "f" ? [{ ...sample(1), costUsd: 100 }] : []),
      subscription: true,
      output,
      confirm,
    });
    expect(confirm).not.toHaveBeenCalled();
    expect(output.mock.calls.flat().join(" ")).not.toContain("$100");
    expect(output).toHaveBeenCalledWith("Estimate empty: no measured history");
  });
});

it("marks missing subscription dollars and rounds batch display without inventing zero cost", () => {
  const subscription = { inputTokens: 1, outputTokens: 2, actions: 1, minutes: 1, e2bMinutes: 0 };
  expect(sumRunUsage([subscription])).toEqual({ ...subscription, costUnavailableRuns: 1 });
  expect(
    sumRunUsage([{ ...sample(1), costUsd: 1.1 }, { ...sample(1), costUsd: 0.8 }, subscription])
  ).toMatchObject({ costUsd: 1.9, costUnavailableRuns: 1 });
});
