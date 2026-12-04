import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AgentEvent, AgentSession, AgentImage } from "@corvo/qa-engine";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import type { Thread, ThreadEvent, Usage } from "@openai/codex-sdk";
import { ephemeralImages } from "./ephemeral-images";
import { auditRollouts } from "./audit";
import type { CodexEnvironment } from "./environment";

class EventQueue {
  private items: AgentEvent[] = [];
  private waiter: ((event: AgentEvent | undefined) => void) | undefined;
  private ended = false;
  push(event: AgentEvent) {
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = undefined;
      resolve(event);
    } else this.items.push(event);
  }
  end() {
    this.ended = true;
    this.waiter?.(undefined);
    this.waiter = undefined;
  }
  next(): Promise<AgentEvent | undefined> {
    if (this.items.length || this.ended) return Promise.resolve(this.items.shift());
    return new Promise((resolve) => {
      this.waiter = resolve;
    });
  }
}
const zeroUsage = (): Usage => ({
  input_tokens: 0,
  cached_input_tokens: 0,
  cache_write_input_tokens: 0,
  output_tokens: 0,
  reasoning_output_tokens: 0,
});

export class CodexSession implements AgentSession {
  get model() {
    return {
      provider: "openai",
      model: this.environment.model,
      seed: "unsupported" as const,
      billingVersion: null,
      parameters: { reasoningEffort: "low" },
    };
  }
  private previous = zeroUsage();
  private readonly closed = new AbortController();
  private active: { done: Promise<void> } | undefined;
  private closing: Promise<void> | undefined;
  private stopping: Promise<void> | undefined;
  private poisoned = false;
  constructor(
    private readonly thread: Thread,
    private readonly environment: CodexEnvironment,
    private readonly killGraceMs: number
  ) {}

  async *turn(
    instruction: string,
    signal?: AbortSignal,
    images?: readonly AgentImage[]
  ): AsyncGenerator<AgentEvent> {
    if (this.closing) throw new Error("Session is closed");
    if (this.active) throw new Error("Session already has an active turn");
    const abort = new AbortController();
    const turnSignal = AbortSignal.any([
      this.closed.signal,
      abort.signal,
      ...(signal ? [signal] : []),
    ]);
    const queue = new EventQueue();
    let escalation: NodeJS.Timeout | undefined;
    const onAbort = () => {
      escalation = setTimeout(
        () => {
          void this.forceStop().catch(() => {});
        },
        this.killGraceMs * 2 + 500
      );
    };
    turnSignal.addEventListener("abort", onAbort, { once: true });
    const done = this.produce(instruction, turnSignal, queue, images).finally(() => {
      turnSignal.removeEventListener("abort", onAbort);
      clearTimeout(escalation);
      queue.end();
    });
    this.active = { done };
    try {
      for (;;) {
        const event = await queue.next();
        if (!event) break;
        // Diagnostics, tool arguments and model text may echo either access credential.
        yield this.redactEvent(event);
      }
    } finally {
      abort.abort();
      await done;
      this.active = undefined;
    }
  }

  close(): Promise<void> {
    this.closing ??= (async () => {
      this.closed.abort();
      try {
        await this.active?.done;
      } finally {
        await this.environment.dispose();
      }
    })();
    return this.closing;
  }

  private async produce(
    instruction: string,
    signal: AbortSignal,
    queue: EventQueue,
    images?: readonly AgentImage[]
  ): Promise<void> {
    let total = this.previous;
    let completed = false;
    let blocked: string | null = null;
    let failure: string | undefined;
    const seen = new Set<string>();
    let imageDir: string | undefined;
    try {
      signal.throwIfAborted();
      if (this.poisoned) throw new Error("Codex session failed its tool isolation audit");
      const attachments: { type: "local_image"; path: string }[] = [];
      if (images?.length) {
        if (this.environment.toolMode !== "none")
          throw new Error("Codex images require an independent tool-free session");
        imageDir = await mkdtemp(join(this.environment.root, "images-"));
        for (const [index, image] of images.entries()) {
          const path = join(imageDir, `${index + 1}.jpg`);
          await writeFile(path, Buffer.from(image.data, "base64"), { mode: 0o600 });
          attachments.push({ type: "local_image", path });
        }
      }
      const events = attachments.length
        ? ephemeralImages(
            this.environment,
            instruction,
            attachments.map((a) => a.path),
            signal
          )
        : (await this.thread.runStreamed(instruction, { signal })).events;
      for await (const event of events) {
        if (signal.aborted) continue;
        if (event.type === "turn.completed") {
          total = event.usage;
          completed = true;
        } else if (event.type === "error") failure = event.message;
        else if (event.type === "turn.failed") failure = event.error.message;
        else if (event.type.startsWith("item.")) {
          const item = (event as Extract<ThreadEvent, { item: unknown }>).item;
          if (["command_execution", "file_change", "web_search", "todo_list"].includes(item.type)) {
            this.poisoned = true;
            throw new Error(`Codex attempted a built-in tool: ${item.type}`);
          }
          if (event.type !== "item.completed") continue;
          if (item.type === "agent_message") queue.push({ kind: "text", text: item.text });
          if (item.type === "error") failure = item.message;
          if (item.type !== "mcp_tool_call" || seen.has(item.id)) continue;
          if (this.environment.toolMode === "none" || item.server !== "qa") {
            this.poisoned = true;
            throw new Error(`Codex connected an unexpected MCP server: ${item.server}`);
          }
          seen.add(item.id);
          const args =
            item.arguments && typeof item.arguments === "object" && !Array.isArray(item.arguments)
              ? (item.arguments as JsonObject)
              : {};
          if (item.tool === "step_blocked")
            blocked = typeof args.reason === "string" ? args.reason : "";
          queue.push({ kind: "tool_call", id: item.id, tool: item.tool, args });
        }
      }
      await this.waitForSupervisor();
      try {
        if (!attachments.length)
          await auditRollouts(this.environment.home, completed, this.environment.toolMode);
      } catch (error) {
        this.poisoned = true;
        throw error;
      }
    } catch (error) {
      if (images?.length) this.poisoned = true;
      failure = signal.aborted
        ? "Turn canceled"
        : error instanceof Error
          ? error.message
          : "Codex turn failed";
    } finally {
      try {
        await this.waitForSupervisor();
        await this.stopping;
      } catch (error) {
        this.poisoned = true;
        failure = error instanceof Error ? error.message : "Codex process cleanup failed";
      }
      try {
        if (imageDir) await rm(imageDir, { recursive: true, force: true });
      } catch {
        this.poisoned = true;
        failure = "Codex image cleanup failed";
      }
      const delta = (key: keyof Usage) =>
        Math.max(
          0,
          Math.round((total[key] ?? 0) - (images?.length ? 0 : (this.previous[key] ?? 0)))
        );
      queue.push({
        kind: "usage",
        inputTokens: delta("input_tokens"),
        outputTokens: delta("output_tokens"),
        cacheReadTokens: delta("cached_input_tokens"),
        cacheWriteTokens: delta("cache_write_input_tokens"),
      });
      this.previous = total;
      queue.push(
        signal.aborted
          ? {
              kind: "turn_end",
              reason: "error",
              message: this.closed.signal.aborted ? "Session closed" : "Turn canceled",
            }
          : failure
            ? { kind: "turn_end", reason: "error", message: failure }
            : !completed
              ? {
                  kind: "turn_end",
                  reason: "error",
                  message: "Codex stream ended without turn.completed",
                }
              : blocked !== null
                ? { kind: "turn_end", reason: "blocked", ...(blocked && { message: blocked }) }
                : { kind: "turn_end", reason: "done" }
      );
    }
  }

  private async waitForSupervisor(): Promise<void> {
    const marker = `${this.environment.wrapper}.running`;
    const deadline = Date.now() + this.killGraceMs * 2 + 2000;
    for (;;) {
      try {
        const record = JSON.parse(await readFile(marker, "utf8")) as {
          pid: number;
          childPid?: number;
        };
        if (
          !(await this.isRunning(record.pid)) &&
          (!record.childPid || !(await this.isGroupRunning(record.childPid)))
        ) {
          await rm(marker, { force: true });
          return;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
        // The wrapper rewrites the record immediately after spawning its CLI.
        if (!(error instanceof SyntaxError)) throw error;
      }
      if (Date.now() >= deadline) {
        await this.forceStop();
        throw new Error("Codex process cleanup exceeded its deadline");
      }
      await delay(10);
    }
  }

  private forceStop(): Promise<void> {
    this.stopping ??= this.killSupervisor().finally(() => {
      this.stopping = undefined;
    });
    return this.stopping;
  }

  private async killSupervisor(): Promise<void> {
    const marker = `${this.environment.wrapper}.running`;
    let record: { pid?: number; childPid?: number };
    try {
      record = JSON.parse(await readFile(marker, "utf8")) as typeof record;
    } catch {
      return;
    }
    for (const pid of [record.childPid ? -record.childPid : undefined, record.pid]) {
      if (!pid || !Number.isInteger(pid) || Math.abs(pid) <= 1) continue;
      try {
        process.kill(pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    const deadline = Date.now() + this.killGraceMs + 1000;
    for (const [pid, group] of [
      [record.childPid, true],
      [record.pid, false],
    ] as const) {
      if (!pid || !Number.isInteger(pid) || pid <= 1) continue;
      while (await (group ? this.isGroupRunning(pid) : this.isRunning(pid))) {
        if (Date.now() >= deadline)
          throw new Error("Codex process did not terminate after SIGKILL");
        await delay(10);
      }
    }
    await rm(marker, { force: true });
  }

  private async isGroupRunning(pgid: number): Promise<boolean> {
    if (!Number.isInteger(pgid) || pgid <= 1) throw new Error("Invalid Codex process group");
    if (process.platform !== "linux") {
      try {
        process.kill(-pgid, 0);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
        throw error;
      }
    }
    // SIGKILL delivery is asynchronous: a group leader can exit before its
    // descendants. Orphan zombies may remain under PID 1, so kill(-pgid, 0)
    // alone cannot distinguish live members from processes awaiting reaping.
    for (const name of await readdir("/proc")) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const stat = await readFile(`/proc/${name}/stat`, "utf8");
        const [state, , group] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (Number(group) === pgid && state !== "Z" && state !== "X") return true;
      } catch (error) {
        if (!["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      }
    }
    return false;
  }

  private async isRunning(pid: number): Promise<boolean> {
    if (!Number.isInteger(pid) || pid <= 1) throw new Error("Invalid Codex supervisor PID");
    try {
      process.kill(pid, 0);
      if (process.platform === "linux") {
        const stat = await readFile(`/proc/${pid}/stat`, "utf8");
        if (stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z")) return false;
      }
      return true;
    } catch (error) {
      if (["ESRCH", "ENOENT"].includes((error as NodeJS.ErrnoException).code ?? "")) return false;
      throw error;
    }
  }

  private redactEvent(event: AgentEvent): AgentEvent {
    const redact = (value: unknown): unknown => {
      if (typeof value === "string")
        return this.environment.secrets.reduce(
          (text, secret) => (secret ? text.split(secret).join("<redacted>") : text),
          value
        );
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === "object")
        return Object.fromEntries(
          Object.entries(value).map(([key, child]) => [key, redact(child)])
        );
      return value;
    };
    return redact(event) as AgentEvent;
  }
}
