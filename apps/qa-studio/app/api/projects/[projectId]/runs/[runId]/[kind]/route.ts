import { DraftUnavailable } from "@corvo/qa-inspect/server";
import { cookies } from "next/headers";
import { localConfig } from "../../../../../../../src/local-config";
import { cookieName, verifyCookie } from "../../../../../../../src/security.mjs";
import { RunAdapter } from "../../../../../../../src/run-adapter";
export const dynamic = "force-dynamic";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ projectId: string; runId: string; kind: string }> }
) {
  const { projectId, runId, kind } = await params,
    config = localConfig();
  if (
    projectId !== config.projectId ||
    !verifyCookie(config, (await cookies()).get(cookieName(config))?.value)
  )
    return Response.json({ error: "not_accessible" }, { status: 404 });
  const context = { principal: "local-owner", projectId } as const;
  const adapter = new RunAdapter(config.qaRoot, projectId);
  try {
    if (kind === "stream" && config.controlSocket)
      return new Response(
        await adapter.streamPage(context, runId, request.headers.get("Last-Event-ID")),
        { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-store" } }
      );
    if (kind === "draft") {
      const draft = await adapter.draft(context, runId, new URL(request.url).searchParams);
      return new Response(draft.content, {
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Disposition": 'attachment; filename="' + draft.filename + '"',
          "X-Content-Type-Options": "nosniff",
        },
      });
    }
    if (kind === "events")
      return Response.json(
        await adapter.events(context, runId, new URL(request.url).searchParams.get("after"))
      );
    if (kind === "shot") {
      const query = new URL(request.url).searchParams;
      return new Response(
        new Uint8Array(await adapter.shot(context, runId, query.get("seq"), query.get("side"))),
        {
          headers: {
            "Content-Type": "image/png",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox; default-src 'none'",
          },
        }
      );
    }
    if (kind === "report")
      return new Response(new Uint8Array(await adapter.report(context, runId)), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Disposition": `attachment; filename="run-${runId}.html"`,
          "Content-Security-Policy": "sandbox; default-src 'none'",
        },
      });
    return Response.json(
      await adapter.replay(context, runId, kind, new URL(request.url).searchParams)
    );
  } catch (error) {
    if (error instanceof DraftUnavailable)
      return Response.json({ error: error.message }, { status: 422 });
    if (error instanceof Error && /^Recording (resources )?too large$/.test(error.message))
      return Response.json({ error: "recording_too_large" }, { status: 413 });
    return Response.json({ error: "artifact_unavailable" }, { status: 404 });
  }
}
