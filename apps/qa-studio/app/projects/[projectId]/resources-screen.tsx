"use client";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/ui/components/button";
import { ResourcesPage } from "../../../src/resources-page";
import type { Resources } from "../../../src/resources-types";
import type { ReadResult } from "../../../src/port";

export function ResourcesScreen(props: { projectId: string; result: ReadResult<Resources> }) {
  const router = useRouter();
  const [pending, transition] = useTransition();
  const retry = () => transition(() => router.refresh());
  return (
    <ResourcesPage
      {...props}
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
