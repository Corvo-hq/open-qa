import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import type { ProgramContext } from "@corvo/qa-engine";
import { runProgram } from "./program-runner.ts";
import { loadFlow } from "./flow-loader.ts";

const directories: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))
  );
});
async function directory() {
  const path = await mkdtemp(join(tmpdir(), "program-test-"));
  directories.push(path);
  return path;
}
function context(signal = new AbortController().signal) {
  return {
    alice: { tool: vi.fn(async () => ({ ok: true, data: {} })), do: vi.fn(async () => {}) },
    bob: { tool: vi.fn(async () => ({ ok: true, data: {} })), do: vi.fn(async () => {}) },
    expect: { web: { visible: vi.fn(async () => {}) } },
    together: vi.fn(async () => [{ ok: true, data: {} }]),
    signal,
  } as unknown as ProgramContext;
}
function source(body: string) {
  return `import { defineFlow } from "@corvo/qa-engine";
export default defineFlow({ key: "isolated", name: "Isolated", story: "Test isolation",
actors: { alice: {}, bob: {} }, views: {}, async run(ctx) { ${body} } });`;
}
async function run(body: string, ctx = context()) {
  const root = await directory();
  const file = join(root, "isolated.flow.ts");
  await writeFile(file, source(body));
  const flow = await loadFlow(file, root);
  await flow.run!(ctx);
  return ctx;
}
const builtin = 'const builtin = process["getBuiltin" + "Module"];';

it("forwards tools, vars/signals, instructions, expectations and together over IPC", async () => {
  const ctx = await run(`
    await ctx.alice.tool("vars_set", { name: "code", value: "4821" });
    await ctx.alice.tool("signal_send", { name: "ready" });
    await ctx.alice.do("Read {{vars.alice.code}}");
    await ctx.expect.web.visible({ actor: "alice", text: "Hello", within: "1s" });
    await ctx.together([{ actor: "alice", tool: "view_list", args: {} }, { actor: "bob", tool: "view_list", args: {} }]);
    void ctx.bob.tool("view_list", {});
  `);
  expect(ctx.alice!.tool).toHaveBeenNthCalledWith(1, "vars_set", { name: "code", value: "4821" });
  expect(ctx.alice!.tool).toHaveBeenNthCalledWith(2, "signal_send", { name: "ready" });
  expect(ctx.alice!.do).toHaveBeenCalledWith("Read {{vars.alice.code}}");
  expect(ctx.expect.web.visible).toHaveBeenCalledWith({
    actor: "alice",
    text: "Hello",
    within: "1s",
  });
  expect(ctx.together).toHaveBeenCalledOnce();
  expect(ctx.bob!.tool).toHaveBeenCalledOnce();
});

it("excludes inherited secrets and injection variables from the worker environment", async () => {
  vi.stubEnv("PROGRAM_TEST_SECRET", "fake-secret-only");
  vi.stubEnv("QA_STAGE_CONFIG", "fake-lease-only");
  vi.stubEnv("NODE_OPTIONS", "--expose-gc");
  const ctx = await run('await ctx.alice.tool("observe", { env: process.env });');
  expect(ctx.alice!.tool).toHaveBeenCalledWith("observe", { env: { LANG: "C.UTF-8", TZ: "UTC" } });
});

it("denies reading fake lease files, even next to the flow, and denies writes outside scratch", async () => {
  const root = join(await directory(), ".qa");
  await mkdir(root);
  const secret = join(root, ".env.local");
  await writeFile(secret, "QA_RESOURCES=fake-lease-only", { mode: 0o600 });
  const ctx = context();
  const file = join(root, "isolated.flow.ts");
  await writeFile(
    file,
    source(`${builtin}
    const fs = builtin("node:fs");
    for (const method of ["readFileSync", "writeFileSync"]) {
      try { fs[method](${JSON.stringify(secret)}, "utf8"); throw new Error("File access allowed"); }
      catch (error) { if (error.code !== "ERR_ACCESS_DENIED") throw error; }
    }
    for (const link of ["symlinkSync", "linkSync"]) {
      try { fs[link](${JSON.stringify(secret)}, "escape"); throw new Error("Link allowed"); }
      catch (error) { if (!["EPERM", "ERR_ACCESS_DENIED"].includes(error.code)) throw error; }
    }
    fs.writeFileSync("scratch.txt", "allowed");
    await ctx.alice.tool("observe", { text: fs.readFileSync("scratch.txt", "utf8") });
  `)
  );
  const flow = await loadFlow(file, root);
  await flow.run!(ctx);
  expect(ctx.alice!.tool).toHaveBeenCalledWith("observe", { text: "allowed" });
  expect(await readFile(secret, "utf8")).toBe("QA_RESOURCES=fake-lease-only");
});

it("blocks real loopback HTTP, raw TCP and UDP with kernel restrictions", async () => {
  const received = vi.fn();
  const server = createServer(received);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    await run(
      `${builtin}
      for (const attempt of [
        () => fetch("http://127.0.0.1:${port}"),
        () => new Promise((resolve, reject) => builtin("node:net").connect(${port}, "127.0.0.1").on("connect", resolve).on("error", reject)),
        () => new Promise((resolve, reject) => { const socket = builtin("node:dgram").createSocket("udp4"); socket.on("error", (error) => { socket.close(); reject(error); }); socket.send("test", ${port}, "127.0.0.1", (error) => { socket.close(); error ? reject(error) : resolve(); }); })
      ]) {
        let denied = false;
        try { await attempt(); } catch { denied = true; }
        if (!denied) throw new Error("Network access allowed");
      }
    `,
      context(AbortSignal.timeout(5000))
    );
    expect(received).not.toHaveBeenCalled();
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

it.each([
  'builtin("node:child_process").spawn(process.execPath, ["-e", "0"])',
  'new (builtin("node:worker_threads").Worker)("0", { ["ev" + "al"]: true })',
  'process.dlopen({ exports: {} }, "/fake-addon.node")',
])("denies additional execution capabilities: %s", async (attempt) => {
  await run(`${builtin}
    try { ${attempt}; throw new Error("Capability allowed"); }
    catch (error) { if (!["ERR_ACCESS_DENIED", "ERR_DLOPEN_DISABLED"].includes(error.code)) throw error; }
  `);
});

it("preserves the parent's step error identity across IPC", async () => {
  const ctx = context();
  const error = new Error("parent step failed");
  vi.mocked(ctx.alice!.do).mockRejectedValue(error);
  await expect(run('await ctx.alice.do("fail");', ctx)).rejects.toBe(error);
});

it("reports crashes and invalid IPC explicitly", async () => {
  await expect(run("process.exit(7);")).rejects.toThrow("Program worker exited unexpectedly (7)");
  await expect(
    run(
      `${builtin} builtin("node:fs").writeSync(3, JSON.stringify({ type: "call", id: 1, method: "unknown" }) + "\\n"); await new Promise(() => {});`
    )
  ).rejects.toThrow("Invalid program worker IPC message");
});

it("stops before dispatching more than 128 unfinished calls", async () => {
  const ctx = context();
  let release!: () => void;
  const pending = new Promise<void>((resolve) => (release = resolve));
  vi.mocked(ctx.alice!.tool).mockImplementation(async () => {
    await pending;
    return { ok: true, data: {}, ms: 0 };
  });
  try {
    await expect(
      run('for (let i = 0; i < 1000; i++) void ctx.alice.tool("wait", {});', ctx)
    ).rejects.toThrow("Program worker exceeded the 128 in-flight call limit");
    expect(ctx.alice!.tool).toHaveBeenCalledTimes(128);
  } finally {
    release();
  }
});

it("bounds queued replies when the worker stops reading stdin", async () => {
  const ctx = context(AbortSignal.timeout(5000));
  vi.mocked(ctx.alice!.tool).mockResolvedValue({
    ok: true,
    ms: 0,
    data: { payload: "x".repeat(100_000) },
  });
  await expect(
    run(
      `process.stdin.pause();
      for (let i = 0; i < 1000; i++) {
        void ctx.alice.tool("reply", {});
        await new Promise(resolve => setTimeout(resolve, 1));
      }`,
      ctx
    )
  ).rejects.toThrow("Program worker is not reading replies (8 MiB pending write limit)");
  expect(vi.mocked(ctx.alice!.tool).mock.calls.length).toBeLessThan(128);
});

it("rejects a reply that would itself exceed the pending write limit", async () => {
  const ctx = context();
  vi.mocked(ctx.alice!.tool).mockResolvedValue({
    ok: true,
    ms: 0,
    data: { payload: "x".repeat(8 * 1024 * 1024) },
  });
  await expect(run('await ctx.alice.tool("reply", {});', ctx)).rejects.toThrow(
    "Program worker is not reading replies (8 MiB pending write limit)"
  );
});

it("releases the in-flight allowance after calls finish", async () => {
  const ctx = await run('for (let i = 0; i < 256; i++) await ctx.alice.tool("reply", {});');
  expect(ctx.alice!.tool).toHaveBeenCalledTimes(256);
});

it("denies priority changes while Node startup and async runtime work remain usable", async () => {
  const ctx = await run(`${builtin}
    const os = builtin("node:os");
    for (const pid of [process.pid, process.ppid]) {
      const priority = os.getPriority(pid);
      let denied = false;
      try { os.setPriority(pid, priority); }
      catch (error) { denied = error.info?.code === "EPERM"; }
      if (!denied || os.getPriority(pid) !== priority) throw new Error("Priority change allowed");
    }
    const fs = builtin("node:fs/promises");
    await fs.writeFile("async.txt", "runtime works");
    const crypto = builtin("node:crypto");
    const digest = await new Promise((resolve, reject) =>
      crypto.pbkdf2("password", "salt", 1, 16, "sha256", (error, key) => error ? reject(error) : resolve(key)));
    await ctx.alice.tool("runtime", {
      text: await fs.readFile("async.txt", "utf8"),
      digest: digest.toString("hex")
    });
  `);
  expect(ctx.alice!.tool).toHaveBeenCalledWith("runtime", {
    text: "runtime works",
    digest: "120fb6cffcf8b32c43e7225256c4f837",
  });
});

it("kills a synchronous infinite loop on deadline and on cancellation", async () => {
  const deadline = new AbortController();
  const timed = context(deadline.signal);
  let timer: ReturnType<typeof setTimeout> | undefined;
  vi.mocked(timed.alice!.do).mockImplementation(async () => {
    // Start the deadline only after the worker is running, even on a busy runner.
    timer = setTimeout(() => deadline.abort(new Error("Program deadline exceeded")), 100);
  });
  try {
    await expect(run('void ctx.alice.do("ready"); while (true) {}', timed)).rejects.toThrow(
      "Program deadline exceeded"
    );
    expect(timed.alice!.do).toHaveBeenCalledWith("ready");
  } finally {
    clearTimeout(timer);
  }
  const cancel = new AbortController();
  const ctx = context(cancel.signal);
  vi.mocked(ctx.alice!.do).mockImplementation(async () => {
    cancel.abort(new Error("Canceled by test"));
  });
  await expect(run('void ctx.alice.do("ready"); while (true) {}', ctx)).rejects.toThrow(
    "Canceled by test"
  );
});

it("uses the checked source snapshot even when the file is changed before run", async () => {
  const root = await directory();
  const file = join(root, "isolated.flow.ts");
  await writeFile(file, source('await ctx.alice.do("checked");'));
  const flow = await loadFlow(file, root);
  await writeFile(file, source('throw new Error("replacement ran");'));
  const ctx = context();
  await flow.run!(ctx);
  expect(ctx.alice!.do).toHaveBeenCalledWith("checked");
});

it("kills an infinite-loop worker when its parent is SIGKILLed", async () => {
  const root = await directory();
  const file = join(root, "parent.mjs");
  await writeFile(
    file,
    `import { runProgram } from ${JSON.stringify(new URL("./program-runner.ts", import.meta.url).href)};
    await runProgram(${JSON.stringify(source('void ctx.alice.tool("ready", { pid: process.pid, scratch: process.cwd() }); while (true) {}'))}, {
      alice: { tool: async (_name, args) => { process.send(args); return { ok: true, data: {} }; } },
      expect: {}, together: async () => [], signal: new AbortController().signal
    });`
  );
  const parent = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), file], {
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  let workerPid: number | undefined;
  try {
    const [ready] = await Promise.race([
      once(parent, "message", { signal: AbortSignal.timeout(5000) }),
      once(parent, "exit").then(() => {
        throw new Error("Test parent exited before readiness");
      }),
    ]);
    workerPid = (ready as { pid: number }).pid;
    directories.push((ready as { scratch: string }).scratch);
    parent.kill("SIGKILL");
    await once(parent, "close");
    await vi.waitFor(async () => {
      try {
        const stat = await readFile(`/proc/${workerPid}/stat`, "utf8");
        expect(stat.split(" ")[2]).toBe("Z");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      }
    });
  } finally {
    parent.kill("SIGKILL");
    if (workerPid) {
      try {
        process.kill(workerPid, "SIGKILL");
      } catch {
        /* Already reaped. */
      }
    }
  }
});

it("disables the SQLite builtin before it can create an external database", async () => {
  const outside = join(await directory(), "escaped.sqlite");
  await run(`${builtin}
    let unavailable = false;
    try {
      const sqlite = builtin("node:sqlite");
      new sqlite.DatabaseSync(${JSON.stringify(outside)}).exec("CREATE TABLE escaped (value TEXT)");
    } catch (error) { unavailable = error.code === "ERR_UNKNOWN_BUILTIN_MODULE" || error instanceof TypeError; }
    if (!unavailable) throw new Error("SQLite available");
  `);
  await expect(access(outside)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([
  'JSON.stringify({ cmd: "NODE_HANDLE_ACK" }) + "\\n"',
  'JSON.stringify({ cmd: "NODE_HANDLE_NACK" }) + "\\n"',
  `' {"type":"call","id":1,"method":"tool","actor":"alice","tool":"observe","args":' + '{"x":'.repeat(2000) + '{}' + '}'.repeat(2000) + '}\\n'`,
  '"x".repeat(2 * 1024 * 1024)',
  'JSON.stringify({ type: "call", id: 1, method: "do", actor: "alice", instruction: "x".repeat(65537) }) + "\\n"',
  'JSON.stringify({ type: "call", id: 1, method: "do", actor: "x".repeat(129), instruction: "short" }) + "\\n"',
  '"{broken JSON}\\n"',
])("rejects hostile pipe frames without crashing the parent: %s", async (payload) => {
  const ctx = context();
  await expect(
    run(
      `${builtin}
    const fs = builtin("node:fs");
    const payload = ${payload};
    // Short writes are possible on a pipe, so write all bytes before hanging.
    const bytes = Buffer.from(payload);
    let offset = 0;
    while (offset < bytes.length) {
      try { offset += fs.writeSync(3, bytes, offset, Math.min(4096, bytes.length - offset)); }
      catch (error) { if (error.code !== "EAGAIN") break; }
    }
    await new Promise(() => {});
  `,
      ctx
    )
  ).rejects.toThrow(/^Invalid program worker IPC message$/);
  expect(ctx.alice!.tool).not.toHaveBeenCalled();
  expect(ctx.alice!.do).not.toHaveBeenCalled();
});

it("rejects an incomplete frame when the worker exits", async () => {
  await expect(
    run(`${builtin}
    builtin("node:fs").writeSync(3, '{"type":'); process.exit(0);
  `)
  ).rejects.toThrow(/^Invalid program worker IPC message$/);
});

it("flushes a valid call larger than pipe capacity before a synchronous loop", async () => {
  const cancel = new AbortController();
  const ctx = context(cancel.signal);
  vi.mocked(ctx.alice!.do).mockImplementation(async () =>
    cancel.abort(new Error("Large call received"))
  );
  await expect(run('void ctx.alice.do("x".repeat(60000)); while (true) {}', ctx)).rejects.toThrow(
    "Large call received"
  );
  expect(ctx.alice!.do).toHaveBeenCalledWith("x".repeat(60000));
});

it("bounds worker heap, file descriptors, file size and scratch location", async () => {
  const ctx = await run(`${builtin}
    const fs = builtin("node:fs");
    const v8 = builtin("node:v8");
    const descriptors = [];
    let nofile = false;
    try { for (let i = 0; i < 150; i++) descriptors.push(fs.openSync("scratch", "w")); }
    catch (error) { nofile = error.code === "EMFILE"; }
    for (const fd of descriptors) fs.closeSync(fd);
    let fsize = false;
    const fd = fs.openSync("large", "w");
    try { fs.ftruncateSync(fd, 65 * 1024 * 1024); }
    catch (error) { fsize = error.code === "EFBIG"; }
    fs.closeSync(fd);
    await ctx.alice.tool("limits", { nofile, fsize, heap: v8.getHeapStatistics().heap_size_limit, scratch: process.cwd() });
  `);
  const args = vi.mocked(ctx.alice!.tool).mock.calls[0]![1];
  expect(args).toMatchObject({ nofile: true, fsize: true });
  expect(args.heap).toBeLessThan(512 * 1024 * 1024);
  expect(args.scratch).toMatch(/\/\.cache\/open-qa\/program-\d+-/);
  await expect(stat(args.scratch as string)).rejects.toMatchObject({ code: "ENOENT" });
});

it.each([false, true])(
  "restores chmod-000 scratch directories without changing failure=%s",
  async (fail) => {
    const promise = run(`${builtin}
    const fs = builtin("node:fs");
    fs.mkdirSync("locked"); fs.writeFileSync("locked/leftover", "data"); fs.chmodSync("locked", 0);
    await ctx.alice.tool("scratch", { path: process.cwd() });
    ${fail ? 'throw new Error("primary failure");' : ""}
  `);
    if (fail) await expect(promise).rejects.toThrow("primary failure");
    else await promise;
  }
);

it("applies the default budget and terminates without an external abort signal", async () => {
  const root = await directory();
  const file = join(root, "isolated.flow.ts");
  await writeFile(file, source("while (true) {}"));
  const flow = await loadFlow(file, root);
  expect(flow.budget?.minutes).toBe(15);
  await expect(runProgram(source("while (true) {}"), context(), 150)).rejects.toThrow(
    /timeout|aborted/i
  );
});

it("keeps other builtin file-output and inspection paths behind permissions", async () => {
  const outside = join(await directory(), "denied-output");
  await run(`${builtin}
    for (const attempt of [
      () => builtin("node:v8").writeHeapSnapshot(${JSON.stringify(outside)}),
      () => process.report.writeReport(${JSON.stringify(outside)}),
      () => builtin("node:inspector").open(),
      () => new (builtin("node:inspector").Session)().connect(),
      () => process["bind" + "ing"]("fs"),
      () => process.loadEnvFile(${JSON.stringify(outside)}),
    ]) {
      let denied = false;
      try { attempt(); } catch (error) { denied = error.code === "ERR_ACCESS_DENIED"; }
      if (!denied) throw new Error("Builtin capability allowed");
    }
    const cache = builtin("node:module").enableCompileCache(${JSON.stringify(outside)});
    if (cache.status !== builtin("node:module").constants.compileCacheStatus.FAILED) throw new Error("Compile cache allowed");
  `);
  await expect(access(outside)).rejects.toMatchObject({ code: "ENOENT" });
});
