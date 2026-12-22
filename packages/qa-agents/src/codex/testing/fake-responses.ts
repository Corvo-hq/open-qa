// A scripted stand-in for the OpenAI Responses API, so the exact tool list
// Codex sends the model, and what happens when the model calls a tool that
// should not exist, can be checked without a model or an account. Each
// request takes the next scripted reply; every request body is kept.
import http from "node:http";

export type Reply =
  | { kind: "message"; text: string }
  | {
      kind: "call";
      name: string;
      args: Record<string, unknown>;
      namespace?: string;
      encryptedReasoning?: string;
    }
  /** A freeform tool such as apply_patch or code mode's `exec`. */
  | { kind: "custom"; name: string; input: string; namespace?: string };

export type FakeRequest = { body: Record<string, unknown> };

export type FakeResponses = {
  baseUrl: string;
  requests: FakeRequest[];
  /** Every request line, including the ones answered 404. */
  seen: string[];
  close: () => Promise<void>;
};

function sse(events: Record<string, unknown>[]): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

export async function startFakeResponses(
  script: Reply[],
  /** Rejects a /responses call with 401 when this returns false. */
  authorize: (authorization: string | undefined) => boolean = () => true
): Promise<FakeResponses> {
  const requests: FakeRequest[] = [];
  const seen: string[] = [];
  let n = 0;
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push(`${req.method} ${req.url}`);
      if (req.method !== "POST" || !req.url?.endsWith("/responses")) {
        res.writeHead(404).end();
        return;
      }
      if (!authorize(req.headers.authorization)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "token_expired", message: "expired" } }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      requests.push({ body });
      const id = `resp_${++n}`;
      const reply = script.shift() ?? { kind: "message", text: "done" };
      const item =
        reply.kind === "message"
          ? {
              type: "message",
              role: "assistant",
              id: `msg_${n}`,
              content: [{ type: "output_text", text: reply.text }],
            }
          : {
              type: reply.kind === "call" ? "function_call" : "custom_tool_call",
              call_id: `call_${n}`,
              name: reply.name,
              ...(reply.namespace ? { namespace: reply.namespace } : {}),
              ...(reply.kind === "call"
                ? { arguments: JSON.stringify(reply.args) }
                : { input: reply.input }),
            };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        sse([
          { type: "response.created", response: { id } },
          ...(reply.kind === "call" && reply.encryptedReasoning
            ? [
                {
                  type: "response.output_item.done",
                  item: {
                    type: "reasoning",
                    id: "rs_fixture",
                    summary: [],
                    encrypted_content: reply.encryptedReasoning,
                  },
                },
              ]
            : []),
          { type: "response.output_item.done", item },
          {
            type: "response.completed",
            response: {
              id,
              usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
            },
          },
        ])
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("fake responses server has no address");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    requests,
    seen,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

/** Tool names as the model sees them, namespaces flattened to `ns.name`. */
export function toolNames(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  const walk = (tools: unknown, prefix: string) => {
    for (const t of (tools as Record<string, unknown>[] | undefined) ?? []) {
      const name = (t.name as string | undefined) ?? (t.type as string);
      if (Array.isArray(t.tools)) walk(t.tools, `${prefix}${name}.`);
      else out.push(prefix + name);
    }
  };
  walk(body.tools, "");
  // Models on the "responses lite" wire format get their tools as an input item.
  for (const item of (body.input as Record<string, unknown>[] | undefined) ?? [])
    if (item.type === "additional_tools") walk(item.tools, "");
  return out.sort();
}
