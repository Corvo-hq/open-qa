import assert from "node:assert/strict";
import { test } from "node:test";
import { readRegistryDist, waitForRegistryDist } from "./release-registry.mjs";

const integrity = "sha512-expected";
const complete = { integrity, attestations: { url: "https://registry.example/attestation" } };
const npmError = (code) =>
  Object.assign(new Error(code), {
    stdout: JSON.stringify({ error: { code } }),
  });

function fakeClock() {
  let elapsed = 0;
  const delays = [];
  return {
    delays,
    now: () => elapsed,
    advance: (ms) => {
      elapsed += ms;
    },
    sleep: async (ms) => {
      delays.push(ms);
      elapsed += ms;
    },
  };
}

test("registry visibility retries E404, transient errors and delayed provenance", async () => {
  const responses = [npmError("E404"), npmError("E503"), { integrity }, complete];
  const clock = fakeClock();
  const read = (spec) =>
    readRegistryDist(spec, (command, args, options) => {
      assert.equal(command, "npm");
      assert(args.includes("--fetch-retries=0"));
      assert(args.includes("--fetch-timeout=10000"));
      assert.equal(options.timeout, 15000);
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return JSON.stringify(next);
    });
  assert.deepEqual(
    await waitForRegistryDist("@example/qa@1.0.0", integrity, { ...clock, read }),
    complete
  );
  assert.deepEqual(clock.delays, [1000, 2000, 4000]);
});

test("new versions and provenance can take two minutes to become visible", async () => {
  for (const pending of [null, { integrity }, npmError("E503")]) {
    const clock = fakeClock();
    const read = (spec) =>
      readRegistryDist(spec, () => {
        if (clock.now() >= 120000) return JSON.stringify(complete);
        if (pending instanceof Error) throw pending;
        if (pending === null) throw npmError("E404");
        return JSON.stringify(pending);
      });
    assert.deepEqual(
      await waitForRegistryDist("pkg@1.0.0", integrity, { ...clock, read }),
      complete
    );
    assert.equal(clock.now(), 121000);
    assert(clock.delays.every((ms) => ms > 0 && ms <= 30000));
  }
});

test("missing versions, provenance and temporary errors stop after ten minutes", async () => {
  for (const pending of [null, { integrity }, npmError("E503")]) {
    const clock = fakeClock();
    const error =
      pending instanceof Error ? Object.assign(pending, { retryable: true }) : undefined;
    await assert.rejects(
      waitForRegistryDist("pkg@1.0.0", integrity, {
        ...clock,
        read: () => {
          assert(clock.now() < 600000, "must not start a read after the deadline");
          if (error) throw error;
          return pending;
        },
      }),
      (failure) => {
        assert.match(failure.message, /after waiting 600 seconds: pkg@1.0.0/);
        if (error) assert.equal(failure.cause, error);
        return true;
      }
    );
    assert.equal(clock.now(), 600000);
    assert.equal(
      clock.delays.reduce((sum, ms) => sum + ms, 0),
      600000
    );
    assert(clock.delays.every((ms) => ms > 0 && ms <= 30000));
  }
});

test("registry read time consumes the deadline and the final read has a smaller timeout", async () => {
  const clock = fakeClock();
  const timeouts = [];
  await assert.rejects(
    waitForRegistryDist("pkg@1.0.0", integrity, {
      ...clock,
      read: (spec, timeout) => {
        assert(clock.now() < 600000);
        assert(timeout > 0 && timeout <= 15000);
        assert(timeout <= 600000 - clock.now());
        timeouts.push(timeout);
        return readRegistryDist(
          spec,
          (command, args, options) => {
            assert.equal(options.timeout, timeout);
            assert(args.includes(`--fetch-timeout=${Math.min(10000, timeout)}`));
            clock.advance(Math.min(12000, timeout));
            throw npmError("E404");
          },
          timeout
        );
      },
    }),
    /after waiting 600 seconds/
  );
  assert.equal(clock.now(), 600000);
  assert(timeouts.at(-1) < 15000);
  assert(clock.delays.reduce((sum, ms) => sum + ms, 0) < 600000);
});

test("integrity and authorization failures stop immediately, even after retries", async () => {
  for (const pendingReads of [0, 7]) {
    for (const response of [
      { ...complete, integrity: "wrong" },
      npmError("E401"),
      npmError("E403"),
    ]) {
      const clock = fakeClock();
      let calls = 0;
      await assert.rejects(
        waitForRegistryDist("pkg@1.0.0", integrity, {
          ...clock,
          read: () =>
            readRegistryDist("pkg@1.0.0", () => {
              if (calls++ < pendingReads) throw npmError("E404");
              if (response instanceof Error) throw response;
              return JSON.stringify(response);
            }),
        }),
        response instanceof Error ? new RegExp(response.message) : /Registry integrity mismatch/
      );
      assert.equal(calls, pendingReads + 1);
      assert.equal(clock.delays.length, pendingReads);
    }
  }
});

test("preflight allows a missing version without waiting", async () => {
  assert.equal(
    await waitForRegistryDist("pkg@1.0.0", integrity, {
      read: () => null,
      allowMissing: true,
      sleep: async () => {
        assert.fail("must return immediately");
      },
    }),
    null
  );
});
