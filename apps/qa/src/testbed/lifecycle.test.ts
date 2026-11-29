import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { startTestStage } from "./stage";

describe("testbed stage lifecycle", () => {
  it("cleans the stage with an open browser and its temp directory after parent SIGKILL", async () => {
    const parent = spawn(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        new URL("./parent.fixture.ts", import.meta.url).pathname,
      ],
      {
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      }
    );
    let pid: number | undefined;
    try {
      const [message] = (await once(parent, "message", { signal: AbortSignal.timeout(15000) })) as [
        { pid: number; directory: string },
      ];
      pid = message.pid;
      const exited = once(parent, "exit");
      parent.kill("SIGKILL");
      await exited;
      await expect
        .poll(
          () => {
            try {
              process.kill(-message.pid, 0);
              return false;
            } catch (error) {
              return (error as NodeJS.ErrnoException).code === "ESRCH";
            }
          },
          { timeout: 5000 }
        )
        .toBe(true);
      await expect.poll(() => existsSync(message.directory), { timeout: 5000 }).toBe(false);
    } finally {
      parent.kill("SIGKILL");
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          // The supervisor normally finishes cleanup before this fallback.
        }
      }
    }
  }, 20000);

  it.each(["crash", "timeout"])(
    "keeps bounded, token-redacted stderr on startup %s",
    async (mode) => {
      const error: unknown = await startTestStage("http://127.0.0.1:1", {
        startupTimeoutMs: 1500,
        command: [
          process.execPath,
          "-e",
          `
        const config = JSON.parse(process.env.QA_STAGE_CONFIG);
        process.stderr.write('x'.repeat(8000) + config.conductorToken + ' ' + Object.values(config.actorTokens).join(' ') + ' STARTUP_DIAGNOSTIC');
        ${mode === "crash" ? "process.exitCode = 1;" : "setInterval(() => {}, 1000);"}
      `,
        ],
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      const message = (error as Error).message;
      expect(message).toContain("STARTUP_DIAGNOSTIC");
      expect(message).not.toMatch(/[a-f0-9]{64}/);
      expect(message.match(/\*\*\*/g)).toHaveLength(3);
      expect(message.length).toBeLessThan(4300);
    }
  );
});
