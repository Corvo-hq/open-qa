import process from "node:process";
import { Buffer } from "node:buffer";
import { writeSync } from "node:fs";
import { createInterface } from "node:readline";

const controller = new globalThis.AbortController();
const pending = new Set();
const replies = new Map();
let sequence = 0;
let started = false;
let closed = false;
const pause = new Int32Array(new SharedArrayBuffer(4));
function send(message) {
  const bytes = Buffer.from(JSON.stringify(message) + "\n");
  let offset = 0;
  // Flush before returning to flow code, which may immediately block the event loop.
  while (offset < bytes.length) {
    try {
      offset += writeSync(3, bytes, offset);
    } catch (error) {
      if (error.code !== "EAGAIN" && error.code !== "EWOULDBLOCK") process.exit(1);
      Atomics.wait(pause, 0, 0, 1);
    }
  }
}
process.stdin.once("end", () => process.exit(1));

function request(call) {
  if (closed) return Promise.reject(new Error("Program flow has already returned"));
  controller.signal.throwIfAborted();
  const id = ++sequence;
  const promise = new Promise((resolve, reject) => {
    replies.set(id, { resolve, reject });
    send({ type: "call", id, ...call });
  });
  pending.add(promise);
  void promise.catch(() => {}).finally(() => pending.delete(promise));
  return promise;
}

createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "abort") {
    controller.abort();
  } else if (message.type === "reply") {
    const reply = replies.get(message.id);
    replies.delete(message.id);
    if (message.ok) reply?.resolve(message.value);
    else {
      const error = new Error(message.error);
      error.callId = message.id;
      reply?.reject(error);
    }
  } else if (message.type === "start" && !started) {
    started = true;
    void run(message);
  }
});

async function run({ code, actors, expectations, engineModule }) {
  const context = Object.assign(Object.create(null), {
    signal: controller.signal,
    together: (calls) => request({ method: "together", calls }),
    expect: Object.create(null),
  });
  for (const actor of actors) {
    context[actor] = {
      tool: (tool, args) => request({ method: "tool", actor, tool, args }),
      do: (instruction) => request({ method: "do", actor, instruction }),
    };
  }
  for (const [surface, names] of Object.entries(expectations)) {
    context.expect[surface] = Object.fromEntries(
      names.map((name) => [name, (params) => request({ method: "expect", surface, name, params })])
    );
  }
  let failure;
  try {
    const module = { exports: {} };
    const require = (name) => {
      if (name !== engineModule) throw new Error("Program imports are disallowed");
      return { defineFlow: (flow) => flow };
    };
    new Function("require", "module", "exports", code)(require, module, module.exports);
    await module.exports.default.run(context);
  } catch (error) {
    failure = {
      error: (error instanceof Error
        ? error.message
        : "Program flow threw a non-Error value"
      ).slice(0, 2048),
      ...(Number.isSafeInteger(error?.callId) ? { callId: error.callId } : {}),
    };
  } finally {
    closed = true;
    await Promise.allSettled(pending);
  }
  send({ type: "done", ...failure });
}

send({ type: "ready" });
