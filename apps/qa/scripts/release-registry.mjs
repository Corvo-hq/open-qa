import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { setTimeout } from "node:timers/promises";

const transient = /^(E429|E5\d\d|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH)$/;

export function readRegistryDist(spec, run = execFileSync) {
  try {
    return JSON.parse(
      run(
        "npm",
        [
          "view",
          spec,
          "dist",
          "--json",
          "--registry=https://registry.npmjs.org/",
          "--userconfig=/dev/null",
          "--fetch-retries=0",
          "--fetch-timeout=10000",
        ],
        { encoding: "utf8", timeout: 15000 }
      )
    );
  } catch (error) {
    let code = error.code;
    if (error.stdout) {
      try {
        code = JSON.parse(String(error.stdout)).error?.code ?? code;
      } catch {
        throw error;
      }
    }
    if (code === "E404") return null;
    if (transient.test(code)) error.retryable = true;
    throw error;
  }
}

export async function waitForRegistryDist(
  spec,
  integrity,
  { read = readRegistryDist, sleep = setTimeout, allowMissing = false } = {}
) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let dist;
    try {
      dist = await read(spec);
    } catch (error) {
      if (!error.retryable || attempt === 4) throw error;
    }
    if (dist === null && allowMissing) return null;
    if (dist) {
      assert.equal(dist.integrity, integrity, `Registry integrity mismatch: ${spec}`);
      if (dist.attestations?.url) return dist;
    }
    assert(attempt < 4, `Registry version/provenance not visible after five checks: ${spec}`);
    await sleep(1000 * 2 ** attempt);
  }
}
