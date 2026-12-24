// A stand-in for the stage's /mcp for the real-model smoke: loopback only, bearer token
// required, three tools. `read_screen` shows a number the model can only learn by calling it.
import http from "node:http";
import { randomInt } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

export interface SmokeMcpServer {
  url: string;
  number: string;
  calls: string[];
  close(): Promise<void>;
}

export async function startSmokeMcpServer(
  token: string,
  screenshot?: string
): Promise<SmokeMcpServer> {
  const number = String(randomInt(1000, 10000));
  const calls: string[] = [];
  const build = () => {
    const server = new McpServer({ name: "qa", version: "0.0.0" });
    server.registerTool(
      "read_screen",
      { description: "Read the text currently shown on the screen.", inputSchema: {} },
      async () => {
        calls.push("read_screen");
        return {
          content: [
            { type: "text", text: `The screen shows the number ${number}.` },
            ...(screenshot
              ? [{ type: "image" as const, mimeType: "image/png", data: screenshot }]
              : []),
          ],
        };
      }
    );
    server.registerTool(
      "wait",
      {
        description: "Wait for the given number of milliseconds.",
        inputSchema: { ms: z.number().int().min(0).max(600_000) },
      },
      async ({ ms }, extra) => {
        calls.push("wait");
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          extra.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        });
        return { content: [{ type: "text", text: "Done waiting." }] };
      }
    );
    server.registerTool(
      "step_blocked",
      {
        description: "Report that the current step cannot be completed, with the reason.",
        inputSchema: { reason: z.string() },
      },
      async () => {
        calls.push("step_blocked");
        return { content: [{ type: "text", text: "Reported." }] };
      }
    );
    return server;
  };

  let allowedHosts: string[] = [];
  const httpServer = http.createServer(async (req, res) => {
    if (req.url !== "/mcp") return void res.writeHead(404).end();
    if (req.headers.authorization !== `Bearer ${token}`) return void res.writeHead(401).end();
    const server = build();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableDnsRebindingProtection: true,
      allowedHosts,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      console.error("smoke mcp request failed:", error instanceof Error ? error.message : error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("smoke mcp server has no address");
  allowedHosts = [`127.0.0.1:${address.port}`];
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    number,
    calls,
    close: () => new Promise((resolve) => httpServer.close(() => resolve())),
  };
}
