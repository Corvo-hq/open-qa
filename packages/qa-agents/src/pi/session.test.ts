import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
it.each(
  ["eof", "cancel", "close"].flatMap((mode) =>
    [
      [2048, "count"], // Usage fits, but terminal does not.
      [2049, "count"], // Exactly 2048 pending events.
      [2050, "count"], // Overflow while producing ordinary events.
      [2049, "bytes"], // Byte bound, before reaching the event-count bound.
    ].map(([count, bound]) => [mode, String(count), String(bound)])
  )
)(
  "survives a paused consumer followed by %s (%s/%s)",
  async (mode, count, bound) => {
    const root = await mkdtemp(join(tmpdir(), "qa-pi-overflow-test-"));
    try {
      const { stdout } = await run(
        process.execPath,
        [
          "--import",
          import.meta.resolve("tsx"),
          fileURLToPath(new URL("./testing/overflow-host.mts", import.meta.url)),
          mode!,
          count!,
          bound!,
        ],
        { timeout: 10_000, env: { PATH: process.env.PATH, TMPDIR: root }, maxBuffer: 256 * 1024 }
      );
      expect(stdout).toContain(
        "host survived; turn ended once; exited settled; private directory removed"
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000
);
