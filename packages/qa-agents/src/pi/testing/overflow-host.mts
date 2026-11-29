import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { preparePiEnvironment } from "../environment";
import { PiSession } from "../session";

const [mode, count, bound] = process.argv.slice(2);
const environment = await preparePiEnvironment(
  {
    actor: "alice",
    model: "fake",
    system: "QA",
    mcp: { url: "http://127.0.0.1:1", token: "fake-token" },
    access: { mode: "env", env: { OPENAI_API_KEY: "fake-key" } },
  },
  { PATH: process.env.PATH }
);
const child = spawn(
  process.execPath,
  [fileURLToPath(new URL("./overflow-pi.mjs", import.meta.url)), count!, bound!],
  { detached: true, stdio: "pipe", env: {} }
);
const session = new PiSession(
  child,
  environment,
  { startupTimeoutMs: 2000, interruptGraceMs: 20, closeGraceMs: 100, killGraceMs: 100 },
  false
);
let stderr = "";
child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
// Installed after the session reader: this marker proves its queue has received the flood.
const flooded = new Promise<void>((resolve) => {
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => {
    output += chunk.toString();
    if (output.includes('"flood_ready"')) resolve();
  });
});
try {
  await session.initialize();
  const controller = new AbortController();
  const iterator = session.turn("flood", controller.signal)[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value.kind, "tool_call");
  const exited = (session as unknown as { exited: Promise<void> }).exited;
  await Promise.race([flooded, exited]);
  if (mode === "eof") child.stdin.write('{"type":"exit"}\n');
  else if (mode === "cancel") controller.abort();
  else void session.close();
  // Prove the exit promise itself settles, rather than only close's timeout race.
  await exited;
  const closing = session.close();
  assert.equal(session.close(), closing);
  await closing;
  const events = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) break;
    events.push(next.value);
    assert.ok(events.length < 2052);
  }
  assert.equal(events.filter((event) => event.kind === "turn_end").length, 1);
  assert.deepEqual(
    events.at(-1),
    {
      kind: "turn_end",
      reason: "error",
      message: "Pi event queue exceeds limits",
    },
    stderr
  );
  await assert.rejects(access(dirname(environment.cwd)), { code: "ENOENT" });
  console.log("host survived; turn ended once; exited settled; private directory removed");
} finally {
  await session.close();
}
