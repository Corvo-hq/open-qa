import { expect, it, vi } from "vitest";
import { draftSmoke } from "./draft-smoke";
import { createCli } from "./cli-program";
it("never invokes drafting without the explicit real-model gate", async () => {
  const run = vi.fn();
  await draftSmoke({}, [], run);
  expect(run).not.toHaveBeenCalled();
  await expect(draftSmoke({ QA_DRAFT_SMOKE: "1" }, [], run)).rejects.toThrow(/--issue/);
  await draftSmoke({ QA_DRAFT_SMOKE: "1" }, ["--issue", "42", "--model", "fake"], run);
  expect(run).toHaveBeenCalledOnce();
});
it("routes draft CLI flags to the API assembly without loading a real runtime", async () => {
  const draft = vi.fn(async () => 0);
  await createCli({ draft }).parseAsync([
    "node",
    "qa",
    "draft",
    "--issue",
    "42",
    "--model",
    "fixture",
    "--suite",
    "smoke",
    "--no-screenshots",
    "--timeout",
    "900000",
  ]);
  expect(draft).toHaveBeenCalledWith(
    expect.objectContaining({
      issue: "42",
      model: "fixture",
      suite: "smoke",
      screenshots: false,
      timeout: "900000",
    })
  );
});

it("passes an issue draft without a model override to project model selection", async () => {
  const draft = vi.fn(async () => 0);
  await createCli({ draft }).parseAsync(["node", "qa", "draft", "--issue", "42"]);
  expect(draft).toHaveBeenCalledWith(expect.objectContaining({ issue: "42" }));
  expect(draft.mock.calls[0]).not.toContainEqual(
    expect.objectContaining({ model: expect.anything() })
  );
});
