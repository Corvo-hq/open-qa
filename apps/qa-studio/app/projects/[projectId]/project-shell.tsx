"use client";
import { useState, type ReactNode } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { StudioShell } from "../../../src/shell";
import { studioUrl, type LinkQuery } from "../../../src/urls";
import { DetailTitleContext, DetailActionsContext } from "./detail-context";
import { lastRunsSearch } from "../../../src/runs-cache";
export function ProjectShell({
  projectId,
  children,
}: {
  projectId: string;
  children: React.ReactNode;
}) {
  const path = usePathname().split("/").slice(3);
  const params = useSearchParams();
  const router = useRouter();
  const [title, setTitle] = useState("Flow");
  const [actions, setActions] = useState<ReactNode>(null);
  const first = path[0] ?? "runs";
  const section = first === "flows" || first === "settings" || first === "design" ? first : "runs";
  return (
    <DetailTitleContext value={setTitle}>
      <DetailActionsContext value={setActions}>
        <StudioShell
          projectId={projectId}
          section={section}
          detail={
            path.length > 1
              ? {
                  title:
                    section === "settings"
                      ? path[1] === "environment"
                        ? "Environment"
                        : path[1] === "runtime"
                          ? "Runtime & stage"
                          : "Config"
                      : title,
                  actions,
                  backLabel:
                    section === "settings"
                      ? "Back to Settings"
                      : section === "runs"
                        ? "Back to Runs"
                        : "Back to Flows",
                  onBack: () => {
                    if (section === "runs") {
                      const search = lastRunsSearch(projectId);
                      router.push(`${studioUrl(projectId, "runs")}${search ? `?${search}` : ""}`);
                      return;
                    }
                    router.push(
                      studioUrl(
                        projectId,
                        section === "settings" ? "settings" : "flows",
                        undefined,
                        section === "settings"
                          ? {}
                          : (Object.fromEntries(
                              ["q", "suite", "tag", "target"].flatMap((key) => {
                                const value = params.get(key);
                                return value ? [[key, value.slice(0, 256)]] : [];
                              })
                            ) as LinkQuery)
                      )
                    );
                  },
                }
              : undefined
          }
        >
          {children}
        </StudioShell>
      </DetailActionsContext>
    </DetailTitleContext>
  );
}
