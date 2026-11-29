import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { loadConsumerRegistry } from "./consumer";

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each([undefined, "0", "1"])(
  "prints raw factory errors only with explicit debug=%s",
  async (debug) => {
    const root = await mkdtemp(join(tmpdir(), "qa-registry-debug-"));
    roots.push(root);
    await mkdir(join(root, "hooks"));
    await writeFile(join(root, "package.json"), '{"type":"module"}');
    await writeFile(
      join(root, "hooks/registry.json"),
      JSON.stringify({ module: "./registry.ts", exportName: "createRegistry", hooks: [] })
    );
    await writeFile(
      join(root, "hooks/registry.ts"),
      'export function createRegistry() { throw new Error("private-factory-error"); }'
    );
    vi.stubEnv("OPEN_QA_DEBUG", debug);
    const output = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(loadConsumerRegistry(root)).rejects.toThrow(
      /^Cannot initialize consumer hook registry$/
    );
    if (debug === "1")
      expect(output).toHaveBeenCalledWith(
        "Consumer hook registry initialization failed:",
        expect.objectContaining({ message: "private-factory-error" })
      );
    else expect(output).not.toHaveBeenCalled();
  }
);
