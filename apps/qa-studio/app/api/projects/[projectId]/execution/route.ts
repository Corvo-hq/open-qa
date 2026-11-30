import { request as localRequest } from "node:http";
import { cookies } from "next/headers";
import { cookieName, verifyCookie } from "../../../../../src/security.mjs";
import { localConfig } from "../../../../../src/local-config";
import { allowsExecution, readExecutionRequest } from "../../../../../src/execution-request";
import { CatalogAdapter } from "../../../../../src/catalog-adapter";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ projectId: string }> }
) {
  const config = localConfig(),
    { projectId } = await params;
  if (!verifyCookie(config, (await cookies()).get(cookieName(config))?.value))
    return Response.json({ error: "Session expired." }, { status: 401 });
  if (
    !config.controlSocket ||
    projectId !== config.projectId ||
    !allowsExecution(request, config.port)
  )
    return Response.json({ error: "Unavailable." }, { status: 403 });
  try {
    const input = await readExecutionRequest(request);
    let body: unknown = input;
    if (input.action === "review") {
      const catalog = await new CatalogAdapter(config.qaRoot, projectId).catalog({
        principal: "local-owner",
        projectId,
      });
      const flow =
        catalog.kind === "success" && catalog.data.flows.find((f) => f.id === input.flowId);
      if (
        !flow ||
        !flow.definition ||
        !flow.source ||
        !catalog.data.targets.some((t) => t.name === input.target)
      )
        return Response.json({ error: "Flow or target unavailable." }, { status: 400 });
      body = { ...input, project: projectId, source: flow.source };
    }
    return await new Promise<Response>((resolve, reject) => {
      const req = localRequest(
        { socketPath: config.controlSocket, path: "/", method: "POST", timeout: 20000 },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (size > 16384) res.destroy(new Error());
            else chunks.push(chunk);
          });
          res.once("error", reject);
          res.once("end", () =>
            resolve(
              new Response(Buffer.concat(chunks).toString(), {
                status: res.statusCode,
                headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
              })
            )
          );
        }
      );
      req.on("error", reject);
      req.on("timeout", () => req.destroy(new Error()));
      req.end(JSON.stringify(body));
    });
  } catch {
    return Response.json({ error: "Execution request unavailable." }, { status: 400 });
  }
}
