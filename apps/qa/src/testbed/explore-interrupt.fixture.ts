import { createCli } from "../cli-program";
import { explore } from "../explore";
await createCli({
  explore: (file, options) =>
    explore(file, {
      ...options,
      runtime: {
        id: "synthetic",
        async start({ mcp }) {
          return {
            close: async () => {},
            async *turn(_, signal) {
              const response = await fetch(mcp.url, {
                method: "POST",
                headers: {
                  authorization: "Bearer " + mcp.token,
                  "content-type": "application/json",
                  accept: "application/json, text/event-stream",
                },
                body: JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "report_finding",
                    arguments: {
                      view: "page",
                      category: "content",
                      title: "Missing guide",
                      severity: "low",
                      reproductionSteps: ["Open help"],
                      description: "No guide",
                      expected: "A guide",
                    },
                  },
                }),
              });
              const body = await response.json();
              if (body.result.isError) throw new Error("Fixture finding failed");
              process.stdout.write("Finding recorded\n");
              await new Promise<void>((resolve) => {
                if (signal?.aborted) resolve();
                else signal?.addEventListener("abort", () => resolve(), { once: true });
              });
              yield { kind: "turn_end", reason: "done" };
            },
          };
        },
      },
    }),
}).parseAsync();
