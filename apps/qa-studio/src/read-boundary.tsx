"use client";
import { useState, type ReactNode } from "react";
import { QueryBoundary } from "@/ui/kit/query-boundary";
import { SkeletonRows } from "@/ui/kit/skeleton";
import { LoadError } from "@/ui/kit/load-error";
import type { ReadResult } from "./port";

/** A failed refresh retains the last successful projection for this mounted scope. */
export function ReadBoundary<T>({
  result,
  label,
  onRetry,
  pending,
  children,
  heading,
  failureDetail,
}: {
  result: ReadResult<T>;
  label: string;
  onRetry: () => void;
  pending: boolean;
  children: (data: T, capturedAt: string, partial: boolean) => ReactNode;
  heading?: ReactNode;
  failureDetail?: string;
}) {
  const [previous, setPrevious] = useState(result.kind === "success" ? result : null);
  if (result.kind === "success" && previous !== result) setPrevious(result);
  const good = result.kind === "success" ? result : previous;
  return (
    <QueryBoundary
      state={
        good
          ? { kind: "content", stale: null, moreFailed: false }
          : { kind: "failed", failure: "unavailable" }
      }
      data={good?.data}
      skeleton={<SkeletonRows count={5} />}
      failed={() => (
        <>
          {heading}
          <LoadError
            message={`Couldn't load ${label}. Studio is unavailable.`}
            detail={
              failureDetail ?? "Check config.yaml and the local source files in the repository."
            }
            onRetry={onRetry}
            retrying={pending}
          />
        </>
      )}
      stale={
        result.kind === "error" && good ? (
          <div className="mb-4">
            <LoadError
              message={`Couldn't refresh ${label}. Showing the last available data.`}
              detail={`Captured ${good.capturedAt}${failureDetail ? `. ${failureDetail}` : ""}`}
              onRetry={onRetry}
              retrying={pending}
            />
          </div>
        ) : null
      }
    >
      {(data) => children(data, good!.capturedAt, good!.completeness === "partial")}
    </QueryBoundary>
  );
}
