import { expect, it, vi } from "vitest";
import { materializeResources } from "./resources";

it("replays mixed legacy/new assets including nested CSS without network access", () => {
  const create = vi
    .spyOn(URL, "createObjectURL")
    .mockImplementation(() => `blob:fixture-${create.mock.calls.length}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  try {
    const resources = materializeResources({
      "open-qa-asset:1": {
        mime: "text/css",
        content: "body { background: url(open-qa-asset:2); }",
        css: true,
      },
      "open-qa-asset:2": { mime: "image/png", content: "YWJj", css: false },
    });
    expect(
      resources.rewrite({
        type: 2,
        timestamp: 0,
        data: { css: "open-qa-asset:1", image: "open-qa-asset:2", missing: "open-qa-asset:3" },
      })
    ).toEqual({
      type: 2,
      timestamp: 0,
      data: { css: "blob:fixture-2", image: "blob:fixture-1", missing: "data:," },
    });
    resources.destroy();
    expect(revoke).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
  }
});
