"use client";
import { useState } from "react";
import { PageHeader } from "@/ui/kit/page-header";
import { EmptyState } from "@/ui/kit/empty-state";
import { LoadError } from "@/ui/kit/load-error";
import { SkeletonRows, StillLoading } from "@/ui/kit/skeleton";
import { Button } from "@/ui/components/button";
import { ControlSpecimens, SheetSpecimens, SpecimenGroup } from "@/ui/specimens";
import { ThemeButtons } from "./theme-buttons";
const states = [
  "Empty",
  "Loading",
  "Error",
  "Stale",
  "Offline",
  "Signed out",
  "Long text",
] as const;
export function DesignPage() {
  const [state, setState] = useState<(typeof states)[number]>("Empty");
  return (
    <>
      <PageHeader title="Design" status="Fixed local specimens" />
      <div className="pb-8">
        <ThemeButtons />
      </div>
      <div className="space-y-8">
        <SpecimenGroup
          title="Read states"
          note="Fixed examples. These controls do not change project data."
        >
          <div className="text-body flex flex-wrap items-center gap-3">
            <label htmlFor="read-state">State</label>
            <select
              id="read-state"
              className="text-phone-action bg-surface-1 border-control-border min-h-11 rounded-md border px-3"
              value={state}
              onChange={(event) => setState(event.target.value as typeof state)}
            >
              {states.map((value) => (
                <option key={value}>{value}</option>
              ))}
            </select>
          </div>
          <div className="border-hairline min-h-40 rounded-lg border p-4">
            {state === "Empty" ? (
              <EmptyState title="No runs yet." hint="Run a flow from the CLI." />
            ) : state === "Error" ? (
              <LoadError
                message="Couldn't load runs. Studio is unavailable."
                onRetry={() => setState("Empty")}
              />
            ) : state === "Loading" ? (
              <>
                <SkeletonRows count={2} />
                <StillLoading />
              </>
            ) : state === "Signed out" ? (
              <p className="text-body">Session expired. Open the new URL from the CLI.</p>
            ) : state === "Offline" ? (
              <p className="text-body">
                Studio is unavailable. Retry when the local server is running.
              </p>
            ) : state === "Stale" ? (
              <div className="text-body space-y-3">
                <p>Couldn’t refresh runs. Showing the last captured data.</p>
                <p className="text-small text-fg-2">Captured Oct 26, 09:40 UTC+8</p>
                <Button variant="secondary" onClick={() => setState("Empty")}>
                  Retry
                </Button>
              </div>
            ) : (
              <p className="text-body break-words">
                A long project name with multiple workspaces and an extended description that wraps
                without hiding the result or creating horizontal scrolling.
                跨多個工作區的專案名稱與測試說明，在窄螢幕仍能換行閱讀。
              </p>
            )}
          </div>
        </SpecimenGroup>
        <ControlSpecimens />
        <SheetSpecimens />
      </div>
    </>
  );
}
