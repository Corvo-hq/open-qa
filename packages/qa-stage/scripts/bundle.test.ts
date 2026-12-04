import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";
import { expect, it } from "vitest";
import { bundleStage } from "./bundle";

it("runs the isolated single-file server with embedded rrweb and records a local rendered view", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qa-stage-bundle-"));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const output = await bundleStage(join(dir, "image"));
    const repeated = await bundleStage(join(dir, "repeat"));
    expect(repeated.bundle.equals(output.bundle)).toBe(true);
    const { dependencies } = JSON.parse(
      await readFile(join(output.outDir, "package.json"), "utf8")
    );
    expect(dependencies).toMatchObject({ "@axe-core/playwright": "4.14.0", "axe-core": "4.14.0" });
    // Only declared runtime dependencies exist beside the bundle; no workspace or rrweb package.
    await mkdir(join(output.outDir, "node_modules"));
    for (const name of Object.keys(dependencies)) {
      const link = join(output.outDir, "node_modules", name);
      await mkdir(dirname(link), { recursive: true });
      await symlink(
        await realpath(new URL(`../node_modules/${name}`, import.meta.url)),
        link,
        "dir"
      );
    }
    const conductorToken = "conductor-fixture-".repeat(3);
    child = spawn(process.execPath, [join(output.outDir, "stage.mjs")], {
      cwd: output.outDir,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        QA_STAGE_CONFIG: JSON.stringify({
          port: 0,
          dir: join(dir, "run"),
          conductorToken,
          actorTokens: { alice: "actor-fixture-".repeat(3) },
          page: { target: "dev", allowedOrigins: ["http://127.0.0.1:1"], timeoutMs: 5000 },
        }),
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr!.on("data", (data) => {
      stderr += String(data);
    });
    const url = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Bundled stage startup timed out: ${stderr}`)),
        5000
      );
      child!.once("exit", () => {
        clearTimeout(timer);
        reject(new Error(`Bundled stage exited: ${stderr}`));
      });
      child!.stdout!.on("data", (data) => {
        const match = String(data).match(/QA stage listening on (http:\/\/\S+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]!);
        }
      });
    });
    expect((await fetch(`${url}/health`)).status).toBe(200);
    expect((await fetch(`${url}/views`, { method: "POST" })).status).toBe(401);
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${url}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${conductorToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(await response.text()).not.toContain("Internal stage error");
      expect(response.status).toBe(200);
    };
    await post("/views", {
      actor: "alice",
      view: "alice.chat",
      type: "rendered",
      template: "chat",
    });
    await post("/record/start", { views: "all" });
    await post("/record/stop", { views: "all" });
    const viewDir = join(dir, "run/views/alice.chat");
    const index = JSON.parse(await readFile(join(viewDir, "index.json"), "utf8")) as {
      blocks: { path: string }[];
    };
    const rows = await Promise.all(
      index.blocks.map(async (block) =>
        gunzipSync(await readFile(join(viewDir, block.path))).toString()
      )
    );
    expect(rows.join("")).toContain('"type":2'); // rrweb full DOM snapshot.
    const exit = once(child, "exit");
    child.kill("SIGTERM");
    expect((await exit)[0]).toBe(0);
    expect(stderr).toBe("");
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
}, 20000);
