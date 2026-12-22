import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { leaseChildEnvironment, leaseTransaction } from "./lease-transaction";

it("inherits the normal flock environment and isolates it for hard attempts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "qa-flock-env-"));
  try {
    vi.stubEnv("PATH", dir);
    vi.stubEnv("QA_FLOCK_TEST", "ordinary");
    for (const hard of [false, true]) {
      const expected = hard ? "" : "ordinary";
      await writeFile(
        join(dir, "flock"),
        '#!/bin/sh\n[ "$QA_FLOCK_TEST" = "' + expected + '" ]\n',
        { mode: 0o700 }
      );
      const lock = () => leaseTransaction(dir, async () => true);
      expect(await (hard ? leaseChildEnvironment.run({ PATH: dir }, lock) : lock())).toBe(true);
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  }
});
