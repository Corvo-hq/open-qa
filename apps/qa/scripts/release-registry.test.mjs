import assert from "node:assert/strict";
import { test } from "node:test";
import { readRegistryDist, waitForRegistryDist } from "./release-registry.mjs";

const integrity = "sha512-expected";
const complete = { integrity, attestations: { url: "https://registry.example/attestation" } };
const npmError = (code) =>
  Object.assign(new Error(code), {
    stdout: JSON.stringify({ error: { code } }),
  });

test("registry visibility retries E404, transient errors and delayed provenance", async () => {
  const responses = [npmError("E404"), npmError("E503"), { integrity }, complete];
  const delays = [];
  const read = (spec) =>
    readRegistryDist(spec, (command, args) => {
      assert.equal(command, "npm");
      assert(args.includes("--fetch-retries=0"));
      assert(args.includes("--fetch-timeout=10000"));
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return JSON.stringify(next);
    });
  assert.deepEqual(
    await waitForRegistryDist("@example/qa@1.0.0", integrity, {
      read,
      sleep: async (ms) => {
        delays.push(ms);
      },
    }),
    complete
  );
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

test("registry retries are bounded and never accept integrity or auth failures", async () => {
  for (const response of [null, { integrity }]) {
    let calls = 0;
    await assert.rejects(
      waitForRegistryDist("pkg@1.0.0", integrity, {
        read: async () => {
          calls++;
          return response;
        },
        sleep: async () => {},
      }),
      /five checks/
    );
    assert.equal(calls, 5);
  }
  for (const response of [{ ...complete, integrity: "wrong" }, npmError("E401")]) {
    let calls = 0;
    await assert.rejects(
      waitForRegistryDist("pkg@1.0.0", integrity, {
        read: () =>
          readRegistryDist("pkg@1.0.0", () => {
            calls++;
            if (response instanceof Error) throw response;
            return JSON.stringify(response);
          }),
        sleep: async () => {
          assert.fail("must fail immediately");
        },
      })
    );
    assert.equal(calls, 1);
  }
  assert.equal(
    await waitForRegistryDist("pkg@1.0.0", integrity, {
      read: async () => null,
      allowMissing: true,
    }),
    null
  );
  assert.throws(() =>
    readRegistryDist("pkg@1.0.0", () => {
      throw npmError("E403");
    })
  );
});
