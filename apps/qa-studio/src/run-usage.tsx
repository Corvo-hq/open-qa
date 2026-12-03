import { usageCost, usageSections, type RunProjection } from "@corvo/qa-inspect";
import { formatNumber } from "@/ui/lib/format-time";
export function RunUsage({
  usage,
  access,
  breakdown,
  compact = false,
}: {
  usage: RunProjection["usage"];
  compact?: boolean;
  access?: RunProjection["modelAccess"];
  breakdown?: RunProjection["usageBreakdown"];
}) {
  const Container = compact ? "span" : "div";
  return (
    <Container className="text-small text-fg-2 block space-y-1 wrap-anywhere tabular-nums">
      {usageSections(usage, access, breakdown).map(({ label, usage, access }) => (
        <Container className="block" key={`${label}:${access}`}>
          <span className="block">
            {label}{" "}
            {usageCost(usage, access) === "Subscription" && label.endsWith("Subscription")
              ? ""
              : usageCost(usage, access)}
          </span>
          {usage && !compact && (
            <details>
              <summary className="cursor-pointer">Tokens</summary>
              <span className="flex flex-wrap gap-x-4 gap-y-1">
                <span>Input {formatNumber(usage.inputTokens)}</span>
                <span>Output {formatNumber(usage.outputTokens)}</span>
                <span>
                  Cache read{" "}
                  {usage.cacheReadTokens === undefined
                    ? "Not recorded"
                    : formatNumber(usage.cacheReadTokens)}
                </span>
                <span>
                  Cache write{" "}
                  {usage.cacheWriteTokens === undefined
                    ? "Not recorded"
                    : formatNumber(usage.cacheWriteTokens)}
                </span>
              </span>
            </details>
          )}
        </Container>
      ))}
    </Container>
  );
}
