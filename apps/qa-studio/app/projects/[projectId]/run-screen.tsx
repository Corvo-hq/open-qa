"use client";
import { useCallback, useContext, useEffect, useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/ui/components/button";
import { PageHeader } from "@/ui/kit/page-header";
import { RunDetailView } from "../../../src/run-detail";
import { ReadBoundary } from "../../../src/read-boundary";
import { studioUrl, validId, validViewId, type LinkQuery } from "../../../src/urls";
import type { ReadResult } from "../../../src/port";
import type { RunDetail } from "../../../src/run-types";
import { DetailTitleContext, DetailActionsContext } from "./detail-context";
export function RunScreen({
  projectId,
  runId,
  result,
}: {
  projectId: string;
  runId: string;
  result: ReadResult<RunDetail>;
}) {
  const router = useRouter(),
    params = useSearchParams(),
    setTitle = useContext(DetailTitleContext),
    setActions = useContext(DetailActionsContext);
  const [pending, start] = useTransition();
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
  useEffect(() => {
    setActions(
      <Button variant="ghost" className="min-h-11" onClick={retry} disabled={pending}>
        {pending ? "Refreshing…" : "Refresh"}
      </Button>
    );
    return () => setActions(null);
  }, [pending, retry, setActions]);
  return (
    <ReadBoundary
      result={result}
      label="run"
      pending={pending}
      onRetry={retry}
      heading={<PageHeader title="Run" />}
    >
      {(data) => (
        <RunDetailView
          data={data}
          projectId={projectId}
          query={query}
          onQuery={(q) =>
            window.history.replaceState(null, "", studioUrl(projectId, "runs", runId, q))
          }
          action={
            <Button variant="ghost" className="min-h-11" onClick={retry} disabled={pending}>
              {pending ? "Refreshing…" : "Refresh"}
            </Button>
          }
        />
      )}
    </ReadBoundary>
  );
}
