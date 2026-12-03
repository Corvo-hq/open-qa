import { cookies } from "next/headers";
import { notFound } from "next/navigation";
import { cookieName, verifyCookie } from "../../../src/security.mjs";
import { localConfig } from "../../../src/local-config";
import { ProjectShell } from "./project-shell";
export default async function ProjectLayout({
  params,
  children,
}: {
  params: Promise<{ projectId: string }>;
  children: React.ReactNode;
}) {
  const { projectId } = await params;
  const config = localConfig();
  if (
    projectId !== config.projectId ||
    !verifyCookie(config, (await cookies()).get(cookieName(config))?.value)
  )
    notFound();
  return (
    <ProjectShell projectId={projectId} executionEnabled={Boolean(config.controlSocket)}>
      {children}
    </ProjectShell>
  );
}
