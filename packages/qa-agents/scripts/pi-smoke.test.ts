import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
it.each([false, true])(
  "cleans up a failed smoke using the default dependency or explicit PATH command (startup failure=%s)",
  async (startupFailure) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-smoke-test-"));
    const key = "fake-provider-smoke-secret";
    let requests = 0;
    const provider = http.createServer(async (req, res) => {
      for await (const chunk of req) void chunk;
      if (req.url === "/v1/model/info") {
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ data: [] }));
        return;
      }
      requests++;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({
          id: "offline",
          object: "chat.completion.chunk",
          created: 1,
          model: "fake-offline",
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "offline fixture" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        })}\n\ndata: [DONE]\n\n`
      );
    });
    await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("No fake provider address");
    try {
      let path = process.env.PATH;
      if (startupFailure) {
        const bin = join(root, "bin");
        await mkdir(bin);
        const script = join(bin, "fail.mjs");
        await writeFile(
          script,
          `import { readFileSync } from 'node:fs';
const config = JSON.parse(readFileSync(process.env.OPEN_QA_PI_CONFIG, 'utf8'));
process.stderr.write('x'.repeat(20000) + process.env.OPENAI_API_KEY.slice(0, 12));
setTimeout(() => {
  process.stderr.write(process.env.OPENAI_API_KEY.slice(12) + ' ' + config.mcp.token + ' diagnostic-tail\\n');
  process.exitCode = 23;
}, 20);
`
        );
        const q = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;
        await writeFile(join(bin, "pi"), `#!/bin/sh\nexec ${q(process.execPath)} ${q(script)}\n`, {
          mode: 0o700,
        });
        path = `${bin}${delimiter}${path}`;
      }
      const command = startupFailure ? process.execPath : "pnpm";
      const args = startupFailure
        ? ["--import", "tsx", "scripts/pi-smoke.ts", "--model", "fake-offline", "--command", "pi"]
        : ["smoke:pi", "--model", "fake-offline"];
      const result = await run(command, args, {
        cwd: resolve(import.meta.dirname, ".."),
        env: {
          PATH: path,
          HOME: process.env.HOME,
          TMPDIR: root,
          NODE_OPTIONS: "--unhandled-rejections=strict",
          NODE_DISABLE_COMPILE_CACHE: "1",
          TSX_DISABLE_CACHE: "1",
          QA_PI_SMOKE: "1",
          OPENAI_API_KEY: key,
          OPENAI_BASE_URL: `http://127.0.0.1:${address.port}/v1`,
        },
        timeout: 15_000,
        maxBuffer: 256 * 1024,
      }).then(
        (output) => ({ code: 0, ...output }),
        (error: unknown) => {
          if (
            !(error instanceof Error) ||
            !("code" in error) ||
            !("stdout" in error) ||
            !("stderr" in error)
          )
            throw error;
          return { code: error.code, stdout: String(error.stdout), stderr: String(error.stderr) };
        }
      );
      expect(result.code, JSON.stringify(result)).toBe(1);
      expect(result.stderr).toContain("Pi smoke failed:");
      expect(result.stderr).not.toMatch(/unhandled|uncaught|at PiSession/i);
      if (startupFailure) {
        expect(result.stderr).toContain("Pi process exited");
        expect(result.stderr).toContain("diagnostic-tail");
        expect(result.stderr).toContain("<redacted>");
        expect(result.stderr).not.toContain(key);
        expect(result.stderr).not.toMatch(/[a-f0-9]{64}/);
        expect(result.stderr.length).toBeLessThan(10_000);
        expect(requests).toBe(0);
      } else {
        expect(result.stdout).toContain("PASS exactly one terminal event");
        expect(result.stdout).toContain("PASS usage is reported");
        expect(result.stderr).toContain("FAIL authenticated QA MCP call");
        expect(requests).toBe(1);
      }
      // tsx creates its own IPC directory even with its compile cache disabled.
      const remaining = (await readdir(root)).filter((name) => !/^tsx-\d+$/.test(name));
      expect(remaining).toEqual(startupFailure ? ["bin"] : []);
    } finally {
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
      await rm(root, { recursive: true, force: true });
    }
  },
  20_000
);
