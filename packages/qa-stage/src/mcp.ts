import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import type { EventInput, EventLog } from "./event-log";

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type ActorEventInput = DistributiveOmit<EventInput, "actor" | "by">;

export interface ActorSession {
  replay?: import("./surface-adapter").ToolContext["replay"];
  readonly actor: string;
  readonly signal?: AbortSignal;
  // Stamps the token's actor and by: "agent" over whatever the event carries.
  emit(event: ActorEventInput): RunEvent;
}

export type RegisterTools = (server: McpServer, session: ActorSession) => void;

// Stateless Streamable HTTP: each request gets a server bound to the actor its
// token names, so no tool argument can choose or change the actor.
export async function handleMcpRequest(
  request: Request,
  actor: string,
  log: Pick<EventLog, "append">,
  registerTools: RegisterTools | undefined
): Promise<Response> {
  const server = new McpServer({ name: "open-qa-stage", version: "0.0.0" });
  registerTools?.(server, {
    actor,
    signal: request.signal,
    emit: (event) => log.append({ ...event, actor, by: "agent" } as EventInput),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await server.close();
  }
}
