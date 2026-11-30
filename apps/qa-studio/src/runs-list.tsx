"use client";
import { RunUsage } from "./run-usage";
import Link from "@/ui/link";
import { PhoneList, PhoneRow } from "@/ui/kit/phone-row";
import { RelativeTime } from "@/ui/kit/relative-time";
import { formatZoned } from "@/ui/lib/format-time";
import { RunStatus, HealedBadge } from "./runs-status";
import { studioUrl } from "./urls";
import type { RunsData } from "./runs-types";

function duration(value: number | null) {
  return value === null ? "Not recorded" : `${Math.round(value / 1000)}s`;
}
export function RunsList({
  projectId,
  data,
  capturedAt,
}: {
  projectId: string;
  data: RunsData;
  capturedAt: string;
}) {
  const now = new Date(capturedAt);
  return (
    <>
      <div className="hidden md:block">
        <table className="text-body w-full table-fixed text-left">
          <caption className="sr-only">
            Recorded runs, newest first. Exact times include their recorded time zone.
          </caption>
          <thead className="text-small text-fg-3 border-hairline border-b">
            <tr>
              <th scope="col" className="w-[30%] py-3 font-medium">
                Flow
              </th>
              <th scope="col" className="w-[20%] font-medium">
                Result
              </th>
              <th scope="col" className="w-[16%] font-medium">
                Test environment
              </th>
              <th scope="col" className="w-[16%] text-right font-medium">
                Started
              </th>
              <th scope="col" className="text-right font-medium">
                Duration
              </th>
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row) => (
              <tr
                key={row.id}
                data-run-id={row.id}
                className="border-hairline hover:bg-surface-1 border-b"
              >
                <td className="py-2 pr-4">
                  <div className="flex items-start gap-2">
                    <Link
                      id={`run-${row.id}`}
                      href={studioUrl(projectId, "runs", row.id)}
                      className="text-fg min-h-11 min-w-0 py-3 font-medium wrap-anywhere hover:underline"
                    >
                      {row.flow}
                    </Link>
                    {row.healed && (
                      <span className="mt-3 shrink-0">
                        <HealedBadge />
                      </span>
                    )}
                  </div>
                  {row.evidenceUnavailable ? (
                    <p className="text-small text-fg-2">Cost and heal evidence unavailable.</p>
                  ) : (
                    <RunUsage
                      compact
                      usage={row.usage}
                      access={row.modelAccess}
                      breakdown={row.usageBreakdown}
                    />
                  )}
                </td>
                <td className="pr-3">
                  <RunStatus status={row.status} />
                </td>
                <td className="text-fg-2 pr-3 wrap-anywhere">{row.target || "Not recorded"}</td>
                <td className="text-right">
                  <RelativeTime value={row.startedAt} now={now} timeZone={row.timeZone} />
                </td>
                <td className="text-small text-fg-2 text-right tabular-nums">
                  {duration(row.duration)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="md:hidden">
        <PhoneList aria-label="Recorded runs" className="[&>li]:max-h-none">
          {data.rows.map((row) => (
            <PhoneRow
              key={row.id}
              icon={<RunStatus status={row.status} iconOnly />}
              title={row.flow}
              href={studioUrl(projectId, "runs", row.id)}
              titleHint={formatZoned(new Date(row.startedAt), { now, timeZone: row.timeZone })}
              meta={
                <span className="flex flex-wrap gap-x-3 gap-y-1 whitespace-normal">
                  <span>{row.status.word}</span>
                  <span>{row.target || "Test environment not recorded"}</span>
                  <span>{duration(row.duration)}</span>
                  {row.healed && <HealedBadge />}
                  <span className="w-full">
                    {row.evidenceUnavailable ? (
                      "Cost and heal evidence unavailable."
                    ) : (
                      <RunUsage
                        compact
                        usage={row.usage}
                        access={row.modelAccess}
                        breakdown={row.usageBreakdown}
                      />
                    )}
                  </span>
                </span>
              }
              trailing={<RelativeTime value={row.startedAt} now={now} timeZone={row.timeZone} />}
            />
          ))}
        </PhoneList>
      </div>
    </>
  );
}
