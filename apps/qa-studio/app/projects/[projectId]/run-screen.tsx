"use client";
import { LiveRun } from "../../../src/live-run";

import { useCallback, useContext, useEffect, useState, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";

import { PageHeader } from "@/ui/kit/page-header";
import { RunDetailView } from "../../../src/run-detail";
import { ReadBoundary } from "../../../src/read-boundary";
import { studioUrl, validId, validViewId, type LinkQuery } from "../../../src/urls";
import type { ReadResult } from "../../../src/port";
import type { RunDetail } from "../../../src/run-types";
import { DetailTitleContext } from "./detail-context";
export function RunScreen({
  projectId,
  runId,
  enabled,
  result,
}: {
  projectId: string;
  runId: string;
  enabled: boolean;
  result: ReadResult<RunDetail>;
}) {
  const router = useRouter(),
    params = useSearchParams(),
    setTitle = useContext(DetailTitleContext);
  const [pending, start] = useTransition();
  const [liveRun, setLiveRun] = useState<string | null>(null);
  const title = result.kind === "success" ? result.data.title : "Run";
  useEffect(() => setTitle(title), [title, setTitle]);
  const raw = params.get("t"),
    step = params.get("step"),
    view = params.get("view");
  const query: LinkQuery = {
    ...(raw && /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? { t: Number(raw) } : {}),
    ...(step && validId(step) ? { step } : {}),
    ...(view && validViewId(view) ? { view } : {}),
  };
  const retry = useCallback(() => start(() => router.refresh()), [router]);

  return (
    <>
      {enabled && (result.kind === "error" || result.data.runDuration === null) && (
        <LiveRun projectId={projectId} id={runId} refresh={retry} onLive={setLiveRun} />
      )}
      <ReadBoundary
        result={result}
        label="run"
        pending={pending}
        onRetry={retry}
        failureDetail="Check the run ID or retry while a new run starts."
        heading={
          <PageHeader
            title="Run"
            back={{ href: studioUrl(projectId, "runs"), label: "Back to Runs" }}
          />
        }
      >
        {(data) => (
          <RunDetailView
            // Positions on the run's clock and on the recordings' own do not carry over.
            key={data.unaligned ? "recording" : "run"}
            live={enabled && liveRun === runId && data.runDuration === null}
            data={data}
            projectId={projectId}
            query={query}
            onQuery={(q) =>
              window.history.replaceState(null, "", studioUrl(projectId, "runs", runId, q))
            }
          />
        )}
      </ReadBoundary>
    </>
  );
}
