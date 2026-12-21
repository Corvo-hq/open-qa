import { z } from "zod";
import { parseUniqueJson, omitImageAttachments, usageSchema } from "@corvo/qa-engine";
import type {
  AgentRuntime,
  ModelAccess,
  CredentialResolver,
  IndependentModel,
  IndependentModelRequest,
  SecretRedactor,
} from "@corvo/qa-engine";

interface Options {
  credentials: CredentialResolver;
  runtime: AgentRuntime;
  redactor: SecretRedactor;
  purpose?: "judge" | "reviewer" | "classifier";
  model?: string;
  localModel?: string;
  subscriptionToken?: string;
  localAccess?: ModelAccess;
  requireTeam?: boolean;
  fetch?: typeof fetch;
}
const completionSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.literal("stop"),
        message: z.object({
          content: z.string().min(1).max(32_000),
          tool_calls: z.array(z.unknown()).max(0).optional(),
          function_call: z.never().optional(),
          refusal: z.null().optional(),
        }),
      })
    )
    .length(1),
});
// Only explicit capability rejections are retryable; authentication, rate limits,
// invalid images, tool violations and general outages remain failures.
function unsupportedImages(message: string): boolean {
  return /(?:does not|doesn't|do not|cannot|can't|not) support.{0,60}(?:image|vision)|(?:image|vision|image_url).{0,60}(?:not supported|unsupported|only supported|not support)|unsupported.{0,30}(?:image|vision)/i.test(
    message
  );
}
class UnsupportedImages extends Error {}
async function readBounded(response: Response): Promise<string> {
  if (!response.body) throw new Error("Missing model response");
  const reader = response.body.getReader();
  let body = "";
  const decoder = new TextDecoder();
  let bytes = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 128_000) throw new Error("Model response too large");
      body += decoder.decode(chunk.value, { stream: true });
    }
    return body + decoder.decode();
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
}
// No actor session/history/stage token enters this adapter. Credentials come solely
// from the run's trusted resolver; a team failure must never spend a personal login.
export class IndependentModelCaller implements IndependentModel {
  constructor(private readonly options: Options) {}
  async complete(request: IndependentModelRequest, signal?: AbortSignal) {
    const purpose = this.options.purpose ?? "judge";
    try {
      signal?.throwIfAborted();
      const access = await this.options.credentials.resolve({
        runtime: "pi",
        actor: purpose,
        purpose,
      });
      signal?.throwIfAborted();
      if (access.mode === "env") {
        this.options.redactor.add(
          Object.values(access.env).filter((value) => value !== access.env.OPENAI_BASE_URL)
        );
        const endpoint = new URL(access.env.OPENAI_BASE_URL ?? "");
        if (
          endpoint.protocol !== "https:" ||
          endpoint.username ||
          endpoint.password ||
          endpoint.search ||
          endpoint.hash ||
          !access.env.OPENAI_API_KEY ||
          !this.options.model
        )
          throw new Error("Invalid independent model configuration");
        for (const imageFallback of [false, true]) {
          const input = imageFallback ? omitImageAttachments(request.input) : request.input;
          const response = await (this.options.fetch ?? fetch)(
            `${endpoint.href.replace(/\/$/, "")}/chat/completions`,
            {
              method: "POST",
              redirect: "manual",
              signal,
              headers: {
                authorization: `Bearer ${access.env.OPENAI_API_KEY}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                model: this.options.model,
                messages: [
                  { role: "system", content: this.options.redactor.text(request.system) },
                  {
                    role: "user",
                    content:
                      request.images?.length && !imageFallback
                        ? [
                            {
                              type: "text",
                              text: JSON.stringify(this.options.redactor.json(input)),
                            },
                            ...request.images.map((image) => ({
                              type: "image_url",
                              image_url: {
                                url: `data:${image.mimeType};base64,${image.data}`,
                              },
                            })),
                          ]
                        : JSON.stringify(this.options.redactor.json(input)),
                  },
                ],
                tools: [],
                tool_choice: "none",
                stream: false,
                response_format: {
                  type: "json_schema",
                  json_schema: { name: purpose, strict: true, schema: request.responseSchema },
                },
              }),
            }
          );
          if (!response.ok) {
            if (
              !imageFallback &&
              request.images?.length &&
              [400, 415, 422].includes(response.status)
            ) {
              const body = parseUniqueJson(await readBounded(response)) as {
                error?: { message?: unknown; code?: unknown };
              };
              const message = body?.error?.message;
              const code = body?.error?.code;
              if (
                (typeof message === "string" && unsupportedImages(message)) ||
                (typeof code === "string" && unsupportedImages(code.replaceAll("_", " ")))
              ) {
                signal?.throwIfAborted();
                continue;
              }
            } else await response.body?.cancel();
            throw new Error("Model unavailable");
          }
          const body = await readBounded(response);
          const parsed = parseUniqueJson(body);
          const responseFields = z
            .object({
              model: z.string().max(200).optional(),
              provider: z.string().max(200).optional(),
              usage: z
                .object({
                  prompt_tokens: z.number().int().nonnegative(),
                  completion_tokens: z.number().int().nonnegative(),
                  prompt_tokens_details: z
                    .object({ cached_tokens: z.number().int().nonnegative().optional() })
                    .optional(),
                  cost: z.number().finite().nonnegative().optional(),
                })
                .optional(),
            })
            .parse(parsed);
          const reported = responseFields.usage;
          const headerCost = response.headers.get("x-litellm-response-cost");
          const cost =
            headerCost === null
              ? reported?.cost
              : headerCost.trim()
                ? Number(headerCost)
                : undefined;
          const known = cost !== undefined && Number.isFinite(cost) && cost >= 0;
          const deployment = response.headers.get("x-litellm-model-id");
          const provider =
            responseFields.provider ?? response.headers.get("x-litellm-model-provider");
          const model = {
            provider: provider ? this.options.redactor.text(provider).slice(0, 200) : null,
            model: responseFields.model
              ? this.options.redactor.text(responseFields.model).slice(0, 200)
              : null,
            ...(deployment && { deployment: this.options.redactor.text(deployment).slice(0, 200) }),
            // The gateway does not report the effective route's seed or seed capability.
            seed: "unknown" as const,
            parameters: { gateway: "litellm", requestedModel: this.options.model, imageFallback },
            billingVersion: known
              ? headerCost === null
                ? "litellm-usage-cost-v1"
                : "litellm-response-cost-v1"
              : null,
          };
          if (reported) {
            request.onUsage?.(
              usageSchema.parse({
                billingMode: "metered",
                inputTokens: reported.prompt_tokens,
                outputTokens: reported.completion_tokens,
                ...(reported.prompt_tokens_details?.cached_tokens !== undefined && {
                  cacheReadTokens: reported.prompt_tokens_details.cached_tokens,
                }),
                ...(known
                  ? { costUsd: cost }
                  : { costUnknown: true, costUnknownReason: "unpriced" }),
                model,
              })
            );
          } else {
            request.onUsage?.({
              inputTokens: 0,
              outputTokens: 0,
              billingMode: "metered",
              ...(known ? { costUsd: cost } : { costUnknown: true }),
              costUnknownReason: "usage-unavailable",
              model,
            });
          }
          signal?.throwIfAborted();
          const result = completionSchema.parse(parsed);
          return {
            text: this.options.redactor.text(result.choices[0]!.message.content),
            source: `team-litellm:${this.options.model}`,
            ...(imageFallback && { imageFallback: true }),
          };
        }
        throw new Error("Model unavailable");
      }
      if (this.options.requireTeam) throw new Error("Server assessments require team credentials");
      // Only the local resolver returns inherit-login for an independent purpose.
      for (const imageFallback of [false, true]) {
        const input = imageFallback ? omitImageAttachments(request.input) : request.input;
        const session = await this.options.runtime.start(
          {
            actor: purpose,
            model: this.options.localModel,
            toolMode: "none",
            mcp: { url: "", token: "" },
            system: `${request.system}\nReturn JSON matching this response schema exactly:\n${JSON.stringify(request.responseSchema)}`,
            access:
              this.options.localAccess ??
              (this.options.runtime.id === "claude-code" && this.options.subscriptionToken
                ? { mode: "env", env: { CLAUDE_CODE_OAUTH_TOKEN: this.options.subscriptionToken } }
                : { mode: "inherit-login" }),
          },
          signal
        );
        let measured = false;
        const billingMode = this.options.localAccess?.mode === "env" ? "metered" : "subscription";
        try {
          let text = "";
          let finished = false;
          for await (const event of session.turn(
            JSON.stringify(this.options.redactor.json(input)),
            signal,
            imageFallback ? undefined : request.images
          )) {
            if (event.kind === "usage") {
              measured = true;
              const { kind: _kind, ...usage } = event;
              request.onUsage?.({
                ...usage,
                billingMode,
                model: usage.model ??
                  session.model ?? {
                    provider: null,
                    model: null,
                    seed: "unknown",
                    billingVersion: null,
                  },
              });
            }
            signal?.throwIfAborted();
            if (finished || event.kind === "tool_call")
              throw new Error("Independent session attempted a tool or continued after completion");
            if (event.kind === "text") text += event.text;
            if (text.length > 32_000) throw new Error("Model response too large");
            if (event.kind === "turn_end") {
              if (event.reason !== "done") {
                if (
                  !imageFallback &&
                  request.images?.length &&
                  event.reason === "error" &&
                  unsupportedImages(event.message ?? "")
                )
                  throw new UnsupportedImages();
                throw new Error("Independent session did not complete");
              }
              finished = true;
            }
          }
          if (!finished) throw new Error("Independent session did not complete");
          return {
            text: this.options.redactor.text(text),
            source: `local-runtime:${this.options.runtime.id}`,
            ...(imageFallback && { imageFallback: true }),
          };
        } catch (error) {
          if (!(error instanceof UnsupportedImages)) throw error;
          signal?.throwIfAborted();
        } finally {
          if (!measured)
            request.onUsage?.({
              inputTokens: 0,
              outputTokens: 0,
              billingMode,
              costUnknown: true,
              costUnknownReason: "usage-unavailable",
              model: session.model,
            });
          await session.close();
        }
      }
      throw new Error("Model unavailable");
    } catch {
      throw new Error("Independent model call failed");
    }
  }
}
