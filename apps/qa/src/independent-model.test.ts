import { describe, expect, it, vi } from "vitest";
import {
  ModelJudge,
  SecretRedactor,
  type AgentRuntime,
  type CredentialResolver,
  type AgentSession,
} from "@corvo/qa-engine";
import { IndependentModelCaller } from "./independent-model";

const request = {
  system: "Trusted system",
  input: { text: "Observed fake-team-key" },
  responseSchema: { type: "object" },
};
function fixture(team = true, purpose: "judge" | "reviewer" | "classifier" = "judge") {
  const resolve = vi.fn<CredentialResolver["resolve"]>(async () =>
    team
      ? {
          mode: "env",
          env: {
            OPENAI_API_KEY: "fake-team-key",
            OPENAI_BASE_URL: "https://proxy.example.test/v1",
          },
        }
      : { mode: "inherit-login" }
  );
  const close = vi.fn(async () => {});
  const turn = vi.fn<AgentSession["turn"]>(async function* () {
    yield { kind: "text", text: "{}" };
    yield { kind: "turn_end", reason: "done" };
  });
  const start = vi.fn<AgentRuntime["start"]>(async () => ({
    close,
    turn,
  }));
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] })
  );
  const caller = new IndependentModelCaller({
    purpose,
    credentials: { resolve },
    runtime: { id: "claude-code", start },
    redactor: new SecretRedactor(),
    model: "qa-judge",
    localModel: "sonnet",
    fetch: fetcher,
  });
  return { caller, resolve, close, start, turn, fetcher };
}

describe("shared independent model caller", () => {
  it.each(["judge", "reviewer", "classifier"] as const)(
    "supplies the response schema to a local %s session",
    async (purpose) => {
      const f = fixture(false, purpose);
      await f.caller.complete(request);
      expect(f.start.mock.calls[0]![0].model).toBe("sonnet");
      expect(f.start.mock.calls[0]![0].system).toContain(JSON.stringify(request.responseSchema));
      expect(f.turn.mock.calls[0]![0]).toBe(JSON.stringify(request.input));
    }
  );
  it("reports billed usage even when the model returns invalid assessment content", async () => {
    const f = fixture();
    const onUsage = vi.fn();
    f.fetcher.mockResolvedValue(
      Response.json(
        {
          choices: [],
          model: "resolved-judge",
          provider: "fake-provider",
          usage: {
            prompt_tokens: 10,
            completion_tokens: 4,
            prompt_tokens_details: { cached_tokens: 2 },
          },
        },
        { headers: { "x-litellm-response-cost": "0.25" } }
      )
    );
    await expect(f.caller.complete({ ...request, onUsage })).rejects.toThrow();
    expect(onUsage).toHaveBeenCalledExactlyOnceWith({
      billingMode: "metered",
      inputTokens: 10,
      outputTokens: 4,
      cacheReadTokens: 2,
      costUsd: 0.25,
      model: {
        model: "resolved-judge",
        provider: "fake-provider",
        seed: "unknown",
        parameters: { gateway: "litellm", requestedModel: "qa-judge", imageFallback: false },
        billingVersion: "litellm-response-cost-v1",
      },
    });
  });
  it("passes local assessment usage to its attempt and closes after budget cancellation", async () => {
    const f = fixture(false);
    const abort = new AbortController();
    f.turn.mockImplementation(async function* () {
      yield { kind: "usage", inputTokens: 1, outputTokens: 2 };
      yield { kind: "turn_end", reason: "done" };
    });
    const onUsage = vi.fn(() => abort.abort());
    await expect(f.caller.complete({ ...request, onUsage }, abort.signal)).rejects.toThrow();
    expect(onUsage).toHaveBeenCalledOnce();
    expect(f.close).toHaveBeenCalledOnce();
  });
  it.each(["judge", "reviewer"] as const)(
    "forwards %s images through team and local calls without redacting pixels",
    async (purpose) => {
      const images = [
        { data: Buffer.from("fake-team-key").toString("base64"), mimeType: "image/jpeg" as const },
      ];
      const f = fixture(true, purpose);
      await f.caller.complete({ ...request, images });
      const body = JSON.parse(f.fetcher.mock.calls[0]![1]!.body as string);
      expect(body.messages[1].content).toEqual([
        { type: "text", text: JSON.stringify({ text: "Observed [redacted]" }) },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${images[0]!.data}` } },
      ]);
      const local = fixture(false, purpose);
      await local.caller.complete({ ...request, images });
      expect(local.turn).toHaveBeenCalledWith(JSON.stringify(request.input), undefined, images);
      expect(local.close).toHaveBeenCalledOnce();
    }
  );
  it("requests team credentials and posts a tool-free redacted completion", async () => {
    const f = fixture();
    expect(await f.caller.complete(request)).toEqual({
      text: "{}",
      source: "team-litellm:qa-judge",
    });
    expect(f.resolve).toHaveBeenCalledWith({ runtime: "pi", actor: "judge", purpose: "judge" });
    const [url, options] = f.fetcher.mock.calls[0]!;
    expect(url).toBe("https://proxy.example.test/v1/chat/completions");
    expect(JSON.parse(options!.body as string)).toMatchObject({
      model: "qa-judge",
      tools: [],
      tool_choice: "none",
    });
    expect(options!.body).not.toContain("fake-team-key");
    expect(f.start).not.toHaveBeenCalled();
  });
  it("requests reviewer team credentials without reusing actor sessions", async () => {
    const f = fixture(true, "reviewer");
    await f.caller.complete(request);
    expect(f.resolve).toHaveBeenCalledWith({
      runtime: "pi",
      actor: "reviewer",
      purpose: "reviewer",
    });
    expect(f.start).not.toHaveBeenCalled();
    const local = fixture(false, "reviewer");
    await local.caller.complete(request);
    expect(local.start.mock.calls[0]![0]).toMatchObject({
      actor: "reviewer",
      toolMode: "none",
      mcp: { url: "", token: "" },
    });
    expect(local.close).toHaveBeenCalledOnce();
  });
  it("uses a fresh local tool-free session and closes it on every call", async () => {
    const f = fixture(false);
    await f.caller.complete(request);
    await f.caller.complete(request);
    expect(f.start).toHaveBeenCalledTimes(2);
    expect(f.start.mock.calls[0]![0]).toMatchObject({
      toolMode: "none",
      mcp: { url: "", token: "" },
    });
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("does not fall back to personal login on team resolution failure", async () => {
    const f = fixture();
    f.resolve.mockRejectedValue(new Error("fake-team-key"));
    await expect(f.caller.complete(request)).rejects.toThrow("Independent model call failed");
    expect(f.start).not.toHaveBeenCalled();
  });
  it("honors explicit local env access and forbids server login fallback", async () => {
    const f = fixture(false);
    const options = {
      credentials: { resolve: f.resolve },
      runtime: { id: "claude-code", start: f.start },
      redactor: new SecretRedactor(),
    };
    const access = { mode: "env" as const, env: { ANTHROPIC_API_KEY: "fake-selected-key" } };
    await new IndependentModelCaller({ ...options, localAccess: access }).complete(request);
    expect(f.start.mock.calls[0]![0].access).toEqual(access);
    f.start.mockClear();
    await expect(
      new IndependentModelCaller({ ...options, requireTeam: true }).complete(request)
    ).rejects.toThrow("Independent model call failed");
    expect(f.start).not.toHaveBeenCalled();
  });
  it.each(["tool_calls", "length"])("rejects team %s finishes", async (finish_reason) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(
      Response.json({
        choices: [
          {
            message: {
              content: "{}",
              ...(finish_reason === "tool_calls" ? { tool_calls: [{}] } : {}),
            },
            finish_reason,
          },
        ],
      })
    );
    await expect(f.caller.complete(request)).rejects.toThrow("Independent model call failed");
  });
  it("refuses local tool calls and always closes the session", async () => {
    const f = fixture(false);
    f.start.mockResolvedValue({
      close: f.close,
      async *turn() {
        yield { kind: "tool_call", id: "x", tool: "web_click", args: {} };
        yield { kind: "turn_end", reason: "done" };
      },
    });
    await expect(f.caller.complete(request)).rejects.toThrow("Independent model call failed");
    expect(f.close).toHaveBeenCalledOnce();
  });
  it.each(["echo", "missing", "wrong", "duplicate", "duplicate-envelope"])(
    "validates nonce and JSON keys through the team HTTP adapter (%s)",
    async (mode) => {
      const f = fixture();
      f.fetcher.mockImplementation(async (_url, options) => {
        const body = JSON.parse(options!.body as string);
        const input = JSON.parse(body.messages[1].content);
        expect(body.response_format.json_schema.schema.required).toContain("nonce");
        const nonce =
          mode === "missing"
            ? undefined
            : mode === "wrong"
              ? "00000000-0000-0000-0000-000000000000"
              : input.nonce;
        let content = JSON.stringify({ nonce, pass: true, confidence: 0.99, reason: "Observed" });
        if (mode === "duplicate")
          content = content.replace('"pass":true', '"pass":false,"p\\u0061ss":true');
        const choices = [{ message: { content }, finish_reason: "stop" }];
        if (mode === "duplicate-envelope")
          return new Response(`{"choices":[],"choices":${JSON.stringify(choices)}}`);
        return Response.json({ choices });
      });
      const judge = new ModelJudge(f.caller);
      expect((await judge.evaluate("Summary names database timeout", {})).verdict).toBe(
        mode === "echo" ? "passed" : "inconclusive"
      );
      expect(f.start).not.toHaveBeenCalled();
    }
  );
});

const imageRequest = {
  ...request,
  input: {
    nonce: "same-nonce",
    evidence: {
      screenshots: [
        { view: "web", phase: "after", shot: "shots/1.png", attachment: 1, image: { bytes: 4 } },
      ],
    },
  },
  images: [{ mimeType: "image/jpeg" as const, data: "ZmFrZQ==" }],
};
it.each(["judge", "reviewer"] as const)(
  "retries unsupported %s team images once with text and the same credentials",
  async (purpose) => {
    const f = fixture(true, purpose);
    f.fetcher.mockResolvedValueOnce(
      Response.json(
        { error: { message: "This model does not support image inputs" } },
        { status: 400 }
      )
    );
    expect(await f.caller.complete(imageRequest)).toMatchObject({
      text: "{}",
      imageFallback: true,
    });
    expect(f.resolve).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    const [url, options] = f.fetcher.mock.calls[1]!;
    expect(url).toBe(f.fetcher.mock.calls[0]![0]);
    expect(options!.headers).toEqual(f.fetcher.mock.calls[0]![1]!.headers);
    const body = JSON.parse(options!.body as string);
    expect(typeof body.messages[1].content).toBe("string");
    expect(JSON.parse(body.messages[1].content)).toEqual({
      nonce: "same-nonce",
      evidence: {
        screenshots: [
          {
            view: "web",
            phase: "after",
            shot: "shots/1.png",
            omitted: "model does not support images",
          },
        ],
      },
    });
    expect(options!.body).not.toContain(imageRequest.images[0]!.data);
  }
);
it.each([401, 429, 500, 400])(
  "does not retry generic HTTP %s errors or switch accounts",
  async (status) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(
      Response.json(
        {
          error: {
            message: status === 400 ? "invalid image data" : "This model does not support images",
          },
        },
        { status }
      )
    );
    await expect(f.caller.complete(imageRequest)).rejects.toThrow("Independent model call failed");
    expect(f.fetcher).toHaveBeenCalledOnce();
    expect(f.start).not.toHaveBeenCalled();
  }
);
it("stops after a rejected text retry", async () => {
  const f = fixture();
  f.fetcher.mockResolvedValue(
    Response.json({ error: { message: "Images are not supported" } }, { status: 422 })
  );
  await expect(f.caller.complete(imageRequest)).rejects.toThrow();
  expect(f.fetcher).toHaveBeenCalledTimes(2);
  expect(f.resolve).toHaveBeenCalledOnce();
});
it("keeps selected env access across fresh image/text sessions and closes both", async () => {
  const f = fixture(false);
  const access = { mode: "env" as const, env: { ANTHROPIC_API_KEY: "fake-selected-key" } };
  const caller = new IndependentModelCaller({
    credentials: { resolve: f.resolve },
    runtime: { id: "claude-code", start: f.start },
    redactor: new SecretRedactor(),
    localAccess: access,
    subscriptionToken: "fake-host-only-subscription",
  });
  f.turn.mockImplementationOnce(async function* () {
    yield { kind: "turn_end", reason: "error", message: "Model does not support images" };
  });
  expect(await caller.complete(imageRequest)).toMatchObject({ imageFallback: true });
  expect(f.resolve).toHaveBeenCalledOnce();
  expect(f.start).toHaveBeenCalledTimes(2);
  expect(f.close).toHaveBeenCalledTimes(2);
  expect(f.start.mock.calls.map(([options]) => options.access)).toEqual([access, access]);
  expect(f.turn.mock.calls[1]![2]).toBeUndefined();
  expect(f.turn.mock.calls[1]![0]).toContain('"omitted":"model does not support images"');
});
it("does not retry cancelled local image calls", async () => {
  const f = fixture(false);
  const abort = new AbortController();
  f.turn.mockImplementationOnce(async function* () {
    abort.abort();
    yield { kind: "turn_end", reason: "error", message: "Model does not support images" };
  });
  await expect(f.caller.complete(imageRequest, abort.signal)).rejects.toThrow();
  expect(f.start).toHaveBeenCalledOnce();
  expect(f.close).toHaveBeenCalledOnce();
});
