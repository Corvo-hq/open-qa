import { cookies } from "next/headers";
import { localConfig } from "../../../../../src/local-config";
import { cookieName, verifyCookie } from "../../../../../src/security.mjs";
import { FileStudioAdapter } from "../../../../../src/file-adapter";
import { parseRunsQuery } from "../../../../../src/runs-query";

export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> }
) {
  const config = localConfig();
  if (!verifyCookie(config, (await cookies()).get(cookieName(config))?.value))
    return Response.json({ error: "session_expired" }, { status: 401 });
  const { projectId } = await params;
  if (projectId !== config.projectId)
    return Response.json({ error: "not_accessible" }, { status: 404 });
  let query;
  try {
    query = parseRunsQuery(new URL(request.url).searchParams);
  } catch {
    return Response.json({ error: "invalid_query" }, { status: 400 });
  }
  const result = await new FileStudioAdapter(config.qaRoot, projectId).runs(
    { principal: "local-owner", projectId },
    query
  );
  return Response.json(result, {
    status: result.kind === "error" ? 503 : 200,
    headers: { "Cache-Control": "no-store" },
  });
}
