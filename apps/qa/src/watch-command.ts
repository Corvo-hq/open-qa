import { startScreenProxy, type ScreenProxy } from "./screen-proxy";
import {
  readScreenFrames,
  screenFramesSchema,
  screenResponseSchema,
  type ScreenAccess,
} from "./screen-url";
import { setTimeout as delay } from "node:timers/promises";
import { resolve } from "node:path";
import { z } from "zod";
import {
  eventsPageSchema,
  runDtoSchema,
  serverIdSchema,
  type RunEvent,
} from "@corvo/qa-engine/protocol";
import { FileRunStore } from "./adapters/file-run-store";
import { QaRemoteClient, type RemoteOptions } from "./remote-command";
import { readWatchState } from "./watch-state";

export interface WatchOptions extends RemoteOptions {
  root?: string;
  remote?: boolean;
  after?: string;
}
export async function watchCommand(
  id: string,
  options: WatchOptions = {},
  deps: {
    store?: Pick<FileRunStore, "getRun" | "readEvents">;
    client?: QaRemoteClient;
    output?: (line: string) => void;
    signal?: AbortSignal;
    wait?: (signal: AbortSignal) => Promise<void>;
    screen?: (root: string, id: string) => Promise<ScreenAccess | undefined>;
  } = {}
): Promise<number> {
  serverIdSchema.parse(id);
  let cursor = z.coerce
    .number()
    .int()
    .nonnegative()
    .parse(options.after ?? 0);
  const root = resolve(options.root ?? ".qa");
  const store = deps.store ?? new FileRunStore(root);
  const client = options.remote ? (deps.client ?? new QaRemoteClient(options)) : undefined;
  const output = deps.output ?? console.log;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const signal = deps.signal
    ? AbortSignal.any([deps.signal, controller.signal])
    : controller.signal;
  let proxy: ScreenProxy | undefined;
  try {
    while (!signal.aborted) {
      let events: readonly RunEvent[];
      let finished: boolean;
      let lastSeq: number;
      if (client) {
        const run = runDtoSchema.parse(await client.call(`/runs/${id}`));
        if (!proxy && !run.result) {
          if (run.id !== id) throw new Error("QA server returned a different run");
          const { available } = screenResponseSchema.parse(await client.call(`/runs/${id}/screen`));
          if (available) {
            proxy = await startScreenProxy(async (signal) =>
              screenFramesSchema.parse(
                await client.call(`/runs/${id}/screen/frames`, "GET", undefined, undefined, signal)
              )
            );
            output(`E2B screen (local session, keep watch running): ${proxy.url}`);
          }
        }
        const page = eventsPageSchema.parse(
          await client.call(`/runs/${id}/events?after=${cursor}&limit=1000`)
        );
        if (run.id !== id || page.runId !== id || page.projectId !== run.projectId)
          throw new Error("QA server returned a different run");
        events = page.events;
        finished = !!run.result;
        lastSeq = run.lastSeq;
      } else {
        const run = await store.getRun(id);
        if (!run) throw new Error(`Run not found: ${id}`);
        events = await store.readEvents(id, cursor);
        finished = !!(run.result || run.exploration);
        lastSeq = run.eventIndex.lastSeq;
        if (!proxy && !finished) {
          const access = await (deps.screen ?? readWatchState)(root, id);
          if (access) {
            proxy = await startScreenProxy((signal) => readScreenFrames(access, signal));
            output(`E2B screen (local session, keep watch running): ${proxy.url}`);
          }
        }
      }
      for (const event of events) {
        if (event.seq <= cursor) continue;
        output(JSON.stringify(event));
        cursor = event.seq;
      }
      if (finished && cursor >= lastSeq) return 0;
      if (events.length >= 1000) continue;
      await (deps.wait ?? ((signal) => delay(1000, undefined, { signal })))(signal);
    }
    return 130;
  } catch (error) {
    if (signal.aborted) return 130;
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await proxy?.close();
  }
}
