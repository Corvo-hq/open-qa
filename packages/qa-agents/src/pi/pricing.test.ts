import http from "node:http";
import { afterEach, expect, it } from "vitest";
import type { AgentStartOptions } from "@corvo/qa-engine";
import { loadPiPrices, piMessageCost } from "./pricing";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closes.splice(0).reverse()) await close();
});
const rates = {
  input_cost_per_token: 0.01,
  output_cost_per_token: 0.02,
  cache_read_input_token_cost: 0.001,
  cache_creation_input_token_cost: 0.015,
};
async function gateway(handler: http.RequestListener) {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closes.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      })
  );
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No gateway address");
  return `http://127.0.0.1:${address.port}`;
}
const start = (base: string): AgentStartOptions => ({
  actor: "visitor",
  system: "QA",
  model: "alias",
  toolMode: "none",
  mcp: { url: "unused", token: "unused" },
  access: { mode: "env", env: { OPENAI_API_KEY: "fake-pricing-key", OPENAI_BASE_URL: base } },
});
it("gets exact gateway alias prices with the same key and preserves a base path", async () => {
  const requests: string[] = [];
  const base = await gateway((req, res) => {
    requests.push(req.url!);
    expect(req.headers.authorization).toBe("Bearer fake-pricing-key");
    res.end(
      JSON.stringify({
        data: [
          {
            model_name: "upstream/alias",
            model_info: { input_cost_per_token: 100, output_cost_per_token: 100 },
          },
          { model_name: "alias", model_info: rates },
        ],
      })
    );
  });
  expect(await loadPiPrices(start(`${base}/proxy/v1/`))).toEqual({ alias: rates, deployments: [] });
  expect(requests).toEqual(["/proxy/v1/model/info"]);
});
it.each(
  [
    [],
    [{ model_name: "other", model_info: rates }],
    [{ model_name: "alias", model_info: {} }],
    [{ model_name: "alias", model_info: { ...rates, input_cost_per_token: null } }],
    [{ model_name: "alias", model_info: { ...rates, input_cost_per_token: -1 } }],
    [{ model_name: "alias", model_info: { ...rates, input_cost_per_token: "0.1" } }],
    [
      { model_name: "alias", model_info: rates },
      { model_name: "alias", model_info: { ...rates, output_cost_per_token: 1 } },
    ],
    [{ model_name: "alias", model_info: { ...rates, input_cost_per_token_above_200k_tokens: 1 } }],
  ].map((data) => ({ data }))
)("leaves missing, invalid or ambiguous prices unknown (%j)", async ({ data }) => {
  const base = await gateway((_req, res) => res.end(JSON.stringify({ data })));
  expect(await loadPiPrices(start(base))).toBeUndefined();
});
it.each(["unauthorized", "invalid-json", "oversized", "timeout"])(
  "tolerates %s without exposing a response",
  async (mode) => {
    const base = await gateway((_req, res) => {
      if (mode === "timeout") return;
      if (mode === "unauthorized") res.writeHead(403);
      res.end(mode === "oversized" ? "x".repeat(8 * 1024 * 1024 + 1) : "fake-private-response");
    });
    expect(await loadPiPrices(start(base))).toBeUndefined();
  }
);
it("does not forward the key on a redirect, and honors cancellation", async () => {
  let leaked = false;
  const target = await gateway((_req, res) => {
    leaked = true;
    res.end();
  });
  const base = await gateway((_req, res) => res.writeHead(302, { location: target }).end());
  expect(await loadPiPrices(start(base))).toBeUndefined();
  expect(leaked).toBe(false);
  const hanging = await gateway(() => {});
  const controller = new AbortController();
  const loading = loadPiPrices(start(hanging), controller.signal);
  controller.abort(new Error("Canceled fixture"));
  await expect(loading).rejects.toThrow("Canceled fixture");
});
it("adds uncached input, output, cache reads and cache writes exactly once", () => {
  expect(
    piMessageCost(
      { alias: rates, deployments: [] },
      { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 }
    )
  ).toBeCloseTo(0.203, 10);
  const noCache = { input_cost_per_token: 0, output_cost_per_token: 0 };
  expect(
    piMessageCost(
      { alias: noCache, deployments: [] },
      { input: 10, output: 2, cacheRead: 0, cacheWrite: 0 }
    )
  ).toBe(0);
  expect(
    piMessageCost(
      { alias: noCache, deployments: [] },
      { input: 10, output: 2, cacheRead: 3, cacheWrite: 0 }
    )
  ).toBeUndefined();
  expect(
    piMessageCost(
      { alias: { ...rates, cache_creation_input_token_cost: undefined }, deployments: [] },
      { input: 10, output: 2, cacheRead: 0, cacheWrite: 4 }
    )
  ).toBeUndefined();
});

it("selects only a unique deployment, preserving unpriced matches and alias fallback", async () => {
  const base = await gateway((_req, res) =>
    res.end(
      JSON.stringify({
        data: [
          { model_name: "alias", model_info: { id: "priced", ...rates } },
          { model_name: "alias", model_info: { id: "unpriced" } },
          { model_name: "other", model_info: { id: "different-alias", ...rates } },
          { model_name: "other", model_info: { id: "duplicate", ...rates } },
          { model_name: "other", model_info: { id: "duplicate" } },
        ],
      })
    )
  );
  const snapshot = await loadPiPrices(start(base));
  const usage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 };
  expect(piMessageCost(snapshot, usage, "priced")).toBeCloseTo(0.203, 10);
  expect(piMessageCost(snapshot, usage, "different-alias")).toBeCloseTo(0.203, 10);
  for (const id of ["unpriced", "duplicate", "missing", undefined])
    expect(piMessageCost(snapshot, usage, id)).toBeUndefined();
});
it("does not fall back from a matched unpriced deployment to valid alias rates", async () => {
  const base = await gateway((_req, res) =>
    res.end(
      JSON.stringify({
        data: [
          { model_name: "alias", model_info: { id: "priced", ...rates } },
          { model_name: "other", model_info: { id: "unpriced" } },
        ],
      })
    )
  );
  const snapshot = await loadPiPrices(start(base));
  const usage = { input: 10, output: 2, cacheRead: 3, cacheWrite: 4 };
  for (const id of ["priced", "missing", undefined])
    expect(piMessageCost(snapshot, usage, id)).toBeCloseTo(0.203, 10);
  expect(piMessageCost(snapshot, usage, "unpriced")).toBeUndefined();
});
