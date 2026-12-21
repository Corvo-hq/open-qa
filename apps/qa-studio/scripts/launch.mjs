#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { readProject } from "../src/files.mjs";
import { createSession } from "../src/security.mjs";
import { unpack } from "./unpack.mjs";
import { protocol, verifyBuild } from "./manifest.mjs";
import { checkReady, waitForExit } from "../src/launch-support.mjs";

const appRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
async function availablePort(requested) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requested, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
let child;
let runtime;
let stopping = false;
async function stop() {
  stopping = true;
  if (!child?.pid || child.exitCode !== null || child.signalCode) return;
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
  await waitForExit(child);
  clearTimeout(timer);
}
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"])
  process.on(signal, () => {
    void stop();
  });
if (process.channel) {
  process.once("disconnect", () => void stop());
  process.channel.unref();
}
try {
  const { values } = parseArgs({
    options: {
      "control-socket": { type: "string" },
      root: { type: "string" },
      port: { type: "string" },
      "no-open": { type: "boolean" },
      "ready-timeout": { type: "string", default: "30000" },
      dev: { type: "boolean" },
    },
  });
  const portNumber = Number(values.port ?? 0),
    timeout = Number(values["ready-timeout"]);
  if (
    !Number.isInteger(portNumber) ||
    portNumber < 0 ||
    portNumber > 65535 ||
    !Number.isInteger(timeout) ||
    timeout < 1 ||
    timeout > 300000
  )
    throw new Error("Invalid port or ready timeout");
  if (values.dev) await (await import("./replay-runtime.mjs")).buildReplay(appRoot);
  const manifest = values.dev
    ? { protocol, fingerprint: "development" }
    : await verifyBuild(appRoot);
  let project;
  try {
    project = await readProject(path.resolve(values.root ?? ".qa"));
  } catch (error) {
    throw new Error(`Cannot read project. ${error.message}`);
  }
  let port;
  try {
    port = await availablePort(portNumber);
  } catch {
    throw new Error("Studio port is unavailable. Choose another --port");
  }
  const config = {
    ...createSession(project.projectId),
    ...project,
    controlSocket: values["control-socket"],
    port,
    protocol,
    fingerprint: manifest.fingerprint,
    readyToken: randomBytes(32).toString("hex"),
    // The server runs without HOME; it reads the same local lease locks as the CLI.
    lockRoot: path.join(homedir(), ".open-qa", "locks"),
  };
  const env = {
    PATH: process.env.PATH,
    NODE_ENV: values.dev ? "development" : "production",
    HOSTNAME: "127.0.0.1",
    PORT: String(port),
    QA_STUDIO_SESSION: JSON.stringify(config),
    NEXT_TELEMETRY_DISABLED: "1",
    // Flow lifecycle states are read with SELECT only; no other database variable is forwarded.
    ...(process.env.QA_DATABASE_URL && { QA_DATABASE_URL: process.env.QA_DATABASE_URL }),
  };
  if (manifest.distribution) runtime = await unpack(appRoot);
  const args = values.dev
    ? [
        fileURLToPath(import.meta.resolve("next/dist/bin/next")),
        "dev",
        "--hostname",
        "127.0.0.1",
        "--port",
        String(port),
      ]
    : [runtime?.server ?? path.join(appRoot, ".next/standalone/apps/qa-studio/server.js")];
  console.log("Starting Studio…");
  const started = performance.now();
  if (stopping) throw new Error("Studio startup cancelled");
  child = spawn(
    process.execPath,
    ["--import", path.join(appRoot, "src/parent-watch.mjs"), ...args],
    {
      cwd: appRoot,
      env,
      stdio: ["pipe", "ignore", "ignore"],
    }
  );
  let childError = false;
  child.on("error", () => {
    childError = true;
  });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  while (!stopping && performance.now() - started < timeout) {
    if (childError || child.exitCode !== null || child.signalCode)
      throw new Error("Studio could not start. Check the port and rebuild Studio");
    if (await checkReady(origin, config, timeout)) {
      if (childError || child.exitCode !== null || child.signalCode)
        throw new Error("Studio stopped during readiness handshake");
      ready = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!ready) {
    if (!stopping)
      throw new Error("Studio ready timeout. Rebuild or increase --ready-timeout <milliseconds>");
  } else {
    const url = `${origin}/session#${config.nonce}`;
    console.log(`Studio ready in ${Math.round(performance.now() - started)} ms`);
    console.log(url);
    await waitForExit(child);
    if (!stopping) throw new Error("Studio stopped unexpectedly");
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "Studio could not start");
  process.exitCode = 1;
} finally {
  await stop();
  await runtime?.cleanup();
}
