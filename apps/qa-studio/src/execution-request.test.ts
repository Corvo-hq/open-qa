import { expect, it } from "vitest";
import { allowsExecution, readExecutionRequest } from "./execution-request";

const port = 4312;
const host = "127.0.0.1:4312";
const origin = "http://" + host;
const input = { action: "status", runId: "run_00000000-0000-4000-8000-000000000001" };
function request(overrides: Record<string, string> = {}, body = JSON.stringify(input)) {
  return new Request(origin, {
    method: "POST",
    headers: {
      host,
      origin,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      ...overrides,
    },
    body,
  });
}

it("accepts a same-origin JSON command", async () => {
  const req = request();
  expect(allowsExecution(req, port)).toBe(true);
  expect(await readExecutionRequest(req)).toEqual(input);
});

it.each([
  ["origin", "https://example.test"],
  ["origin", "http://localhost:4312"],
  ["origin", "http://127.0.0.1:4313"],
  ["origin", ""],
  ["sec-fetch-site", "cross-site"],
  ["sec-fetch-site", "none"],
  ["content-type", "text/plain"],
  ["host", "localhost:4312"],
  ["content-length", "2049"],
])("rejects %s=%s", (header, value) => {
  expect(allowsExecution(request({ [header]: value }), port)).toBe(false);
});

it("enforces the body limit in bytes even without Content-Length", async () => {
  const command = JSON.stringify(input);
  await expect(readExecutionRequest(request({}, command.padEnd(2048)))).resolves.toEqual(input);
  await expect(readExecutionRequest(request({}, command.padEnd(2049)))).rejects.toThrow();
});
