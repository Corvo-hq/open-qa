import { expect, it, vi } from "vitest";
import { createEngine } from "./engine";
import { IndependentModelCaller } from "./independent-model";

vi.mock("./independent-model", { spy: true });

it.each(["codex", "claude-code"] as const)(
  "passes the provider override or flow fallback to the tool-free caller for %s",
  (runtimeId) => {
    vi.mocked(IndependentModelCaller).mockClear();
    createEngine({
      root: "/unused",
      allowConsumerHooks: false,
      brief: { qaMd: "", personas: {} },
      target: { url: "https://example.invalid" },
      runtimeId,
      model: "flow-model",
      reviewerConfig: { localModel: { openai: "openai-reviewer" } },
      classifierConfig: {
        timeoutMs: 60000,
        screenshots: true,
        localModel: { anthropic: "anthropic-classifier" },
      },
    });
    const calls = vi.mocked(IndependentModelCaller).mock.calls.map(([opts]) => opts);
    expect(calls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          purpose: "reviewer",
          localModel: runtimeId === "codex" ? "openai-reviewer" : "flow-model",
        }),
        expect.objectContaining({
          purpose: "classifier",
          localModel: runtimeId === "codex" ? "flow-model" : "anthropic-classifier",
        }),
      ])
    );
  }
);
