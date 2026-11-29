"use client";
import Link from "@/ui/link";
import { PageHeader } from "@/ui/kit/page-header";
import { EmptyState } from "@/ui/kit/empty-state";
import { LoadError } from "@/ui/kit/load-error";
import { SectionLayout } from "@/ui/shell/section-layout";
import type { ReadResult, ShellOverview } from "./port";
import { studioUrl } from "./urls";

export function ShellPage({
  projectId,
  section,
  overview,
}: {
  projectId: string;
  section: "runs" | "flows" | "settings";
  overview: ReadResult<ShellOverview>;
}) {
  const title = section === "runs" ? "Runs" : section === "flows" ? "Flows" : "Settings";
  const content =
    overview.kind === "error" ? (
      <LoadError
        message={`Couldn't load ${title.toLowerCase()}. Studio is unavailable.`}
        onRetry={() => location.reload()}
      />
    ) : section === "runs" ? (
      <EmptyState
        title={overview.data.hasRuns ? "Recorded runs are available on disk." : "No runs yet."}
        hint={
          overview.data.hasRuns
            ? "Use the CLI to open a run report. Run browsing is coming in a later update."
            : "Run a flow from the CLI."
        }
        action={
          <Link
            className="text-body text-fg border-control-border hover:bg-surface-2 inline-flex min-h-11 items-center rounded-md border px-4"
            href={studioUrl(projectId, "flows")}
          >
            Browse flows
          </Link>
        }
      />
    ) : section === "flows" ? (
      <EmptyState
        title="Flow browsing is coming in a later update."
        hint="Use the CLI to validate and run flows in this project."
      />
    ) : (
      <EmptyState
        title="No settings pages available yet."
        hint="Read-only configuration, environment and runtime information will appear here as readers become available."
      />
    );
  return (
    <>
      <PageHeader title={title} status="Local, read only" />
      {section === "settings" ? (
        <SectionLayout
          label="Settings pages"
          items={[{ href: studioUrl(projectId, "settings"), label: "Overview", active: true }]}
        >
          {content}
        </SectionLayout>
      ) : (
        content
      )}
    </>
  );
}
