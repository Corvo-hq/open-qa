import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { setTimeout } from "node:timers/promises";

const transient = /^(E429|E5\d\d|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH)$/;

export function readRegistryDist(spec, run = execFileSync, timeout = 15000) {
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
          `--fetch-timeout=${Math.min(10000, timeout)}`,
        ],
        { encoding: "utf8", timeout }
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
  {
    read = (spec, timeout) => readRegistryDist(spec, execFileSync, timeout),
    sleep = setTimeout,
    now = () => performance.now(),
    allowMissing = false,
  } = {}
) {
  const startedAt = now();
  const deadline = startedAt + 10 * 60 * 1000;
  let delay = 1000;
  let lastError;
  while (true) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      throw new Error(
        `Registry version/provenance not visible after waiting ${Math.ceil((now() - startedAt) / 1000)} seconds: ${spec}`,
        { cause: lastError }
      );
    }
    let dist;
    try {
      dist = await read(spec, Math.min(15000, Math.max(1, Math.floor(remaining))));
      lastError = undefined;
    } catch (error) {
      if (!error.retryable) throw error;
      lastError = error;
    }
    if (dist === null && allowMissing) return null;
    if (dist) {
      assert.equal(dist.integrity, integrity, `Registry integrity mismatch: ${spec}`);
      if (dist.attestations?.url) return dist;
    }
    const wait = Math.min(delay, deadline - now());
    if (wait > 0) await sleep(wait);
    delay = Math.min(delay * 2, 30000);
  }
}
