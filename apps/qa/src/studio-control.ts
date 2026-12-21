import { ModelConfigError } from "@corvo/qa-engine/model-settings";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdtemp, link, open, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { setupReasons } from "./run-setup-error";
import { reviewFlow, StudioError, type Review } from "./studio-review";

const runId = z.string().regex(/^run_[\da-f-]{36}$/);
const command = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("review"),
    project: z.string(),
    flowId: z.string().regex(/^[a-f0-9]{64}$/),
    source: z.string().max(1024),
    target: z.string().min(1).max(128),
  }),
  z.strictObject({
    action: z.literal("start"),
    ticket: z.uuid(),
    key: z.uuid(),
    accepted: z.boolean(),
  }),
  z.strictObject({ action: z.enum(["stop", "status"]), runId }),
]);
type Result = { runId: string; state: string; reason?: string };
type Ticket = {
  review: Review;
  request: Extract<z.infer<typeof command>, { action: "review" }>;
  expires: number;
  start?: { key: string; result: Promise<Result> };
};
async function lockOwner(lock: string) {
  const handle = await open(lock, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const bytes = Buffer.alloc(64);
    if (!(await handle.stat()).isFile()) return;
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    const active = runId.safeParse(bytes.toString("utf8", 0, bytesRead));
    return active.success ? active.data : undefined;
  } finally {
    await handle.close();
  }
}
export async function acquireStudioLock(root: string, id: string) {
  const lock = join(root, ".studio-run.lock"),
    staging = lock + "." + randomUUID();
  await writeFile(staging, id, { mode: 0o600, flag: "wx" });
  try {
    try {
      await link(staging, lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new StudioError(
        `Another run holds the project lock at ${lock}. Check its worker and resource leases before manually clearing a stale lock.`,
        409,
        await lockOwner(lock)
      );
    }
  } finally {
    await unlink(staging);
  }
  return async () => {
    try {
      if ((await lockOwner(lock)) === id) await unlink(lock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  };
}
export async function listenStudio(directory: string) {
  const root = await realpath(directory),
    temp = await mkdtemp(join(tmpdir(), "open-qa-"));
  const path = join(temp, "control.sock"),
    tickets = new Map<string, Ticket>();
  const runs = new Map<string, Result>();
  let active: { stop: () => void; done: Promise<void>; runId: string } | undefined;
  let closing = false;
  async function start(t: Ticket, accepted: boolean): Promise<Result> {
    const r = t.request;
    const current = await reviewFlow(root, r.project, r.source, r.flowId, r.target);
    if (JSON.stringify(current) !== JSON.stringify(t.review))
      throw new StudioError("Configuration changed; review again.");
    if (current.prompt && !accepted)
      throw new StudioError("Confirm this cost estimate to continue.", 400);
    const id = "run_" + randomUUID();
    const release = await acquireStudioLock(root, id);
    try {
      if (closing) throw new StudioError("Launcher is closing.");
      const worker = fork(fileURLToPath(new URL("./studio-worker.ts", import.meta.url)), [], {
        execArgv: ["--import", import.meta.resolve("tsx")],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const result: Result = { runId: id, state: "starting" };
      if (runs.size >= 128) runs.delete(runs.keys().next().value!);
      runs.set(id, result);
      let timer: NodeJS.Timeout | undefined;
      const stop = () => {
        if (result.state === "stopping") return;
        result.state = "stopping";
        if (worker.connected) worker.send("stop", () => {});
        timer = setTimeout(() => worker.kill("SIGKILL"), 15000);
      };
      let saved = false;
      worker.on("message", (m) => {
        if (typeof m === "string" && Object.hasOwn(setupReasons, m))
          result.reason = setupReasons[m as keyof typeof setupReasons];
        if (m === "saved") saved = true;
        if (m === "running" && result.state === "starting") result.state = "running";
      });
      const done = new Promise<void>((resolveDone) => {
        worker.once("error", () => {
          result.state = "failed";
          result.reason = "Studio could not launch the local worker. Restart Studio and try again.";
        });
        worker.once("close", async (_code, signal) => {
          clearTimeout(timer);
          result.state = signal ? "interrupted" : saved ? "finished" : "failed";
          // A forcibly interrupted worker may still own external leases. Preserve its lock for inspection.
          if (!signal)
            await release().catch(() => {
              result.state = "interrupted";
            });
          if (active?.runId === id) active = undefined;
          resolveDone();
        });
      });
      active = { runId: id, stop, done };
      worker.send(
        { root, path: resolve(root, r.source), runId: id, review: current, accepted },
        (error) => {
          if (error) stop();
        }
      );
      return result;
    } catch (error) {
      await release();
      throw error;
    }
  }
  const server = createServer(async (req, res) => {
    const reply = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(value));
    };
    try {
      if (closing || req.method !== "POST" || req.url !== "/")
        throw new StudioError("Unavailable.", 403);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4096) throw new StudioError("Request too large.", 413);
        chunks.push(chunk);
      }
      const parsed = command.safeParse(JSON.parse(Buffer.concat(chunks).toString()));
      if (!parsed.success) throw new StudioError("Invalid request.", 400);
      const input = parsed.data;
      if (input.action === "review") {
        const review = await reviewFlow(
          root,
          input.project,
          input.source,
          input.flowId,
          input.target
        );
        for (const [k, t] of tickets) if (t.expires <= Date.now()) tickets.delete(k);
        if (tickets.size >= 128)
          throw new StudioError("Too many recent reviews. Try again later.", 429);
        const ticket = randomUUID();
        tickets.set(ticket, { request: input, review, expires: Date.now() + 10 * 60000 });
        return reply(200, { ticket, ...review });
      }
      if (input.action === "start") {
        const t = tickets.get(input.ticket);
        if (!t || t.expires <= Date.now()) throw new StudioError("Review expired; review again.");
        if (t.start && t.start.key !== input.key)
          throw new StudioError("This review has already been used.");
        t.start ??= { key: input.key, result: start(t, input.accepted) };
        return reply(200, await t.start.result);
      }
      const result = runs.get(input.runId);
      if (!result) throw new StudioError("This launcher does not own the run.", 404);
      if (input.action === "stop" && active?.runId === input.runId) active.stop();
      reply(200, result);
    } catch (error) {
      if (error instanceof StudioError)
        reply(error.status, { error: error.message, runId: error.runId });
      else if (error instanceof ModelConfigError) reply(400, { error: error.message });
      else
        reply(400, {
          error: "Unable to read or start this flow. Review the project configuration.",
        });
    }
  });
  server.requestTimeout = 10000;
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(path, res);
  });
  return {
    path,
    async close() {
      closing = true;
      const closed = new Promise<void>((res) => server.close(() => res()));
      active?.stop();
      await Promise.all([closed, active?.done]);
      await rm(temp, { force: true, recursive: true });
    },
  };
}
