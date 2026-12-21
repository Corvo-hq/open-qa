import { DiagnosticsAdapter } from "../../../../src/diagnostics-adapter";
import { DiagnosticsScreen } from "../diagnostics-screen";
import { cookies } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { localConfig } from "../../../../src/local-config";
import { cookieName, verifyCookie } from "../../../../src/security.mjs";
import { RunsPage } from "../../../../src/runs-page";
import { CatalogAdapter } from "../../../../src/catalog-adapter";
import { lifecycleReader } from "../../../../src/lifecycle-reader";
import { validId, studioUrl } from "../../../../src/urls";
import { CatalogScreen } from "../catalog-screen";
import { RunScreen } from "../run-screen";
import { RunAdapter } from "../../../../src/run-adapter";
import { ResourcesAdapter } from "../../../../src/resources-adapter";
import { databaseSecrets, resourcesDbReader } from "../../../../src/resources-db";
import { ResourcesScreen } from "../resources-screen";
export const dynamic = "force-dynamic";
export default async function Page({
  params,
}: {
  params: Promise<{ projectId: string; path?: string[] }>;
}) {
  const { projectId, path = ["runs"] } = await params;
  const config = localConfig();
  if (
    projectId !== config.projectId ||
    !verifyCookie(config, (await cookies()).get(cookieName(config))?.value)
  )
    notFound();
  const section = path[0];
  if (
    (path.length !== 1 &&
      !(
        path.length === 2 &&
        (((section === "flows" || section === "runs") && validId(path[1])) ||
          (section === "settings" &&
            ["config", "environment", "runtime", "resources"].includes(path[1])))
      )) ||
    (section !== "runs" && section !== "flows" && section !== "settings" && section !== "design")
  )
    notFound();
  if (section === "design") redirect(studioUrl(projectId, "runs"));
  if (section === "settings" && !path[1]) redirect(studioUrl(projectId, "settings", "config"));
  const context = { principal: "local-owner", projectId } as const;
  if (section === "runs" && path[1])
    return (
      <RunScreen
        key={path[1]}
        projectId={projectId}
        runId={path[1]}
        enabled={Boolean(config.controlSocket)}
        result={await new RunAdapter(config.qaRoot, projectId).detail(context, path[1])}
      />
    );
  if (section === "settings" && path[1] === "resources")
    return (
      <ResourcesScreen
        projectId={projectId}
        result={await new ResourcesAdapter(config.qaRoot, projectId, {
          lockRoot: config.lockRoot,
          db: resourcesDbReader(),
          secrets: databaseSecrets(),
        }).resources(context)}
      />
    );
  const catalog = new CatalogAdapter(config.qaRoot, projectId, lifecycleReader());
  if (section === "flows")
    return (
      <CatalogScreen
        key={`flows:${path[1] ?? "list"}`}
        projectId={projectId}
        section="flows"
        root={config.qaRoot}
        enabled={Boolean(config.controlSocket)}
        resource={path[1]}
        result={await catalog.catalog(context)}
      />
    );
  if (section === "settings" && (path[1] === "environment" || path[1] === "runtime")) {
    const [result, configuration] = await Promise.all([
      new DiagnosticsAdapter(config.qaRoot, projectId).diagnostics(context),
      catalog.configuration(context),
    ]);
    return (
      <DiagnosticsScreen
        key={path[1]}
        projectId={projectId}
        section={path[1]}
        result={result}
        configuration={configuration}
      />
    );
  }
  if (section === "settings")
    return (
      <CatalogScreen
        key="config"
        projectId={projectId}
        section="config"
        result={await catalog.configuration(context)}
      />
    );
  return <RunsPage projectId={projectId} />;
}
