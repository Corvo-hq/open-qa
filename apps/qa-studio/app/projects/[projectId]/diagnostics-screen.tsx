"use client";
import { useTransition } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@/ui/components/button";
import { DiagnosticsPage } from "../../../src/diagnostics-page";
import type { Diagnostics } from "../../../src/diagnostics-types";
import type { Configuration } from "../../../src/catalog-types";
import type { ReadResult } from "../../../src/port";
import { studioUrl } from "../../../src/urls";
export function DiagnosticsScreen(props: {
  projectId: string;
  section: "environment" | "runtime";
  result: ReadResult<Diagnostics>;
  configuration: ReadResult<Configuration>;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const [pending, transition] = useTransition();
  const retry = () => transition(() => router.refresh());
  return (
    <DiagnosticsPage
      {...props}
      target={params.get("target")?.slice(0, 128) ?? ""}
      onTarget={(target) =>
        router.replace(studioUrl(props.projectId, "settings", props.section, { target }), {
          scroll: false,
        })
      }
      pending={pending}
      onRetry={retry}
      action={
        <Button variant="ghost" size="sm" className="min-h-11" onClick={retry} disabled={pending}>
          {pending ? "Refreshing…" : "Refresh"}
        </Button>
      }
    />
  );
}
