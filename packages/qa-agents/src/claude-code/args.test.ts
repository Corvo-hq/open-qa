import { expect, it } from "vitest";
import { claudeArgs } from "./args";

it.each([
  [0.1 + 0.2, "0.3"],
  [1.23456789, "1.234567"],
  [1.23, "1.23"],
  [1, "1"],
  [1e-6, "0.000001"],
  [0.0000005, undefined],
  [1e21, "1000000000000000000000"],
  [0.000000999999999999, undefined],
  [0.000001000000000001, "0.000001"],
  [1.234567, "1.234567"],
  [1.2345669999999997, "1.234566"],
  [Number.MIN_VALUE, undefined],
  [
    Number.MAX_VALUE,
    new Intl.NumberFormat("en-US", { useGrouping: false }).format(Number.MAX_VALUE),
  ],
  [1e-7, undefined],
  [0.00000049, undefined],
] as const)(
  "formats budget %s as a plain decimal or omits an unrepresentable cap",
  (maxBudgetUsd, expected) => {
    const args = claudeArgs({ mcpConfigPath: "/fake/mcp.json", system: "", maxBudgetUsd });
    const index = args.indexOf("--max-budget-usd");
    if (expected === undefined) expect(index).toBe(-1);
    else {
      expect(args[index + 1]).toBe(expected);
      expect(Number(args[index + 1])).toBeLessThanOrEqual(maxBudgetUsd);
      expect(args[index + 1]).toMatch(/^\d+(?:\.\d{1,6})?$/);
    }
  }
);
