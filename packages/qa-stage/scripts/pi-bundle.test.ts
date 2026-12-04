import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it } from "vitest";
import { bundleStage } from "./bundle";

it.each(["dependency", "PATH"])(
  "runs the bundled Pi worker with Pi from %s against a loopback fake provider",
  async (source) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-bundle-"));
    const requests: Record<string, unknown>[] = [];
    let pricingRequests = 0;
    const backend = createServer(async (req, res) => {
      expect(req.headers.authorization).toBe("Bearer fake-bundle-key");
      if (req.url === "/v1/model/info") {
        pricingRequests++;
        res.end(
          JSON.stringify({
            data: [
              {
                model_name: "fake-cheap",
                model_info: { input_cost_per_token: 1, output_cost_per_token: 1 },
              },
            ],
          })
        );
        return;
      }
      let body = "";
      for await (const chunk of req) body += String(chunk);
      requests.push(JSON.parse(body));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "x-litellm-response-cost": "0.0001",
      });
      res.end(
        `data: ${JSON.stringify({ id: "fake", object: "chat.completion.chunk", created: 1, model: "fake-cheap", choices: [{ index: 0, delta: { role: "assistant", content: "bundled reply" }, finish_reason: "stop" }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } })}\n\ndata: [DONE]\n\n`
      );
    });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await new Promise<void>((resolve) => backend.listen(0, "127.0.0.1", resolve));
      const address = backend.address();
      if (!address || typeof address === "string") throw new Error("Missing address");
      const output = await bundleStage(join(root, "image"));
      await mkdir(join(output.outDir, "node_modules"));
      for (const name of Object.keys(JSON.parse(output.runtime).dependencies)) {
        const link = join(output.outDir, "node_modules", name);
        await mkdir(dirname(link), { recursive: true });
        await symlink(
          await realpath(new URL(`../node_modules/${name}`, import.meta.url)),
          link,
          "dir"
        );
      }
      const cli = join(
        dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent/rpc-entry"))),
        "cli.js"
      );
      const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      await writeFile(join(root, "pi"), `#!/bin/sh\nexec ${q(process.execPath)} ${q(cli)} "$@"\n`, {
        mode: 0o700,
      });
      await symlink(process.execPath, join(root, "node"));
      if (source === "dependency") {
        await rm(join(root, "pi"));
        await mkdir(join(output.outDir, "node_modules/@earendil-works"));
        await symlink(
          await realpath(
            new URL("../node_modules/@earendil-works/pi-coding-agent", import.meta.url)
          ),
          join(output.outDir, "node_modules/@earendil-works/pi-coding-agent"),
          "dir"
        );
      }
      child = spawn(process.execPath, [join(output.outDir, "stage.mjs"), "--agent"], {
        cwd: output.outDir,
        env: {
          PATH: root,
          QA_AGENT_CONFIG: JSON.stringify({
            runtime: "pi",
            actor: "alice",
            system: "BUNDLED-QA-ONLY",
            model: "fake-cheap",
            toolMode: "none",
            mcp: { url: "http://127.0.0.1:9/mcp", token: "fake-unused-stage" },
            access: {
              mode: "env",
              env: {
                OPENAI_API_KEY: "fake-bundle-key",
                OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
              },
            },
          }),
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const exit = once(child, "exit");
      let stderr = "";
      child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
      const lines = createInterface({ input: child.stdout! });
      const events: Record<string, unknown>[] = [];
      for await (const line of lines) {
        const event = JSON.parse(line);
        events.push(event);
        if (event.kind === "ready")
          child.stdin!.write(JSON.stringify({ instruction: "go" }) + "\n");
        if (event.kind === "turn_end") {
          child.stdin!.end();
          break;
        }
      }
      expect(await exit, stderr).toEqual([0, null]);
      expect(events).toContainEqual({ kind: "text", text: "bundled reply" });
      expect(events).toContainEqual(expect.objectContaining({ kind: "usage", costUsd: 0.0001 }));
      expect(events.at(-1)).toEqual({ kind: "turn_end", reason: "done" });
      expect(pricingRequests).toBe(1);
      expect(requests[0]?.tools ?? []).toEqual([]);
      expect(JSON.stringify(requests)).toContain("BUNDLED-QA-ONLY");
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        const exit = once(child, "exit");
        child.kill("SIGKILL");
        await exit;
      }
      backend.closeAllConnections();
      await new Promise<void>((resolve) => backend.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000
);
