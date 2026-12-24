import { cookies } from "next/headers";
import { localConfig } from "../../../../../src/local-config";
import { cookieName, trustedRequest, verifyCookie } from "../../../../../src/security.mjs";
import { allowsExecution, readBoundedJson } from "../../../../../src/execution-request";
import { ModelSettingsError, modelSummary, saveModelConfig } from "../../../../../src/model-config";

async function handle(request: Request, { params }: { params: Promise<{ projectId: string }> }) {
  const config = localConfig();
  const h = request.headers;
  if (
    (await params).projectId !== config.projectId ||
    !verifyCookie(config, (await cookies()).get(cookieName(config))?.value) ||
    !trustedRequest(h.get("host"), h.get("origin"), h.get("sec-fetch-site"), config.port)
  )
    return Response.json({ error: "Unavailable." }, { status: 403 });
  const writable = !!config.controlSocket && process.env.HOSTNAME === "127.0.0.1";
  if (request.method === "POST" && (!writable || !allowsExecution(request, config.port)))
    return Response.json({ error: "Local writable Studio required." }, { status: 403 });
  try {
    const summary =
      request.method === "POST"
        ? await saveModelConfig(config.qaRoot, await readBoundedJson(request))
        : await modelSummary(config.qaRoot);
    return Response.json({ ...summary, writable }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof ModelSettingsError)
      return Response.json({ error: error.message }, { status: error.status });
    return Response.json(
      { error: "Check the provider, model, key format and project .env file." },
      { status: 400 }
    );
  }
}
export { handle as GET, handle as POST };
