import { z } from "zod";
import type { ResultTransports } from "./result-notifier";

export type ResultHttp = (url: URL, init: RequestInit) => Promise<Response>;
const repoSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/)
  .max(200)
  .refine((value) => value.split("/").every((part) => part !== "." && part !== ".."));
const commentsSchema = z
  .array(
    z.object({
      id: z.number().int().positive(),
      body: z.string().max(65_536),
      performed_via_github_app: z.object({ id: z.number().int().positive() }).nullable().optional(),
    })
  )
  .max(100);

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error("Missing response body");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2 * 1024 * 1024) throw new Error("Response size limit exceeded");
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createGitHubResultTransport(options: {
  appId: number;
  repositories: readonly string[];
  installationToken: (signal: AbortSignal) => Promise<string>;
  http: ResultHttp;
}): ResultTransports["github"] {
  if (
    !z.number().int().positive().safeParse(options.appId).success ||
    !z.array(repoSchema).min(1).safeParse(options.repositories).success
  )
    throw new Error("Invalid QA GitHub transport configuration");
  async function request(repository: string, path: string, signal: AbortSignal, body?: unknown) {
    if (!options.repositories.includes(repository)) throw new Error("Unknown QA repository");
    const token = await options.installationToken(signal);
    if (!/^[\x21-\x7e]{1,4096}$/.test(token)) throw new Error("Invalid QA App token");
    signal.throwIfAborted();
    const response = await options.http(
      new URL(`https://api.github.com/repos/${repository}/${path}`),
      {
        method: body === undefined ? "GET" : path.startsWith("issues/comments/") ? "PATCH" : "POST",
        redirect: "error",
        signal,
        headers: {
          authorization: `Bearer ${token}`,
          accept: "application/vnd.github+json",
          "content-type": "application/json",
          "user-agent": "open-qa",
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      }
    );
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("QA GitHub request failed");
    }
    return response;
  }
  async function write(repository: string, path: string, body: unknown, signal: AbortSignal) {
    const response = await request(repository, path, signal, body);
    await response.body?.cancel();
  }
  async function safe<T>(action: () => Promise<T>): Promise<T> {
    try {
      return await action();
    } catch {
      throw new Error("QA result delivery failed");
    }
  }
  return {
    appId: options.appId,
    status: (input, signal) =>
      safe(async () => {
        if (!/^[a-f0-9]{40,64}$/.test(input.sha)) throw new Error("Invalid QA commit");
        await write(
          input.repository,
          `statuses/${input.sha}`,
          {
            state: input.state,
            context: input.context,
            description: input.description,
            ...(input.targetUrl && { target_url: input.targetUrl }),
          },
          signal
        );
      }),
    comments: (input, signal) =>
      safe(async () => {
        z.number().int().positive().parse(input.pullRequest);
        z.number().int().min(1).max(100).parse(input.page);
        const response = await request(
          input.repository,
          `issues/${input.pullRequest}/comments?per_page=100&page=${input.page}`,
          signal
        );
        const comments = commentsSchema.parse(await readJson(response));
        return {
          comments: comments.map((comment) => ({
            id: comment.id,
            body: comment.body,
            appId: comment.performed_via_github_app?.id ?? null,
          })),
          ...(comments.length === 100 && { nextPage: input.page + 1 }),
        };
      }),
    createComment: (input, signal) =>
      safe(async () => {
        z.number().int().positive().parse(input.pullRequest);
        await write(
          input.repository,
          `issues/${input.pullRequest}/comments`,
          { body: input.body },
          signal
        );
      }),
    updateComment: (input, signal) =>
      safe(async () => {
        z.number().int().positive().parse(input.id);
        await write(input.repository, `issues/comments/${input.id}`, { body: input.body }, signal);
      }),
  };
}

export function createDiscordResultTransport(options: {
  webhook: string;
  http: ResultHttp;
}): ResultTransports["discord"] {
  let webhook: URL;
  try {
    webhook = new URL(options.webhook);
    if (
      webhook.origin !== "https://discord.com" ||
      webhook.username ||
      webhook.password ||
      webhook.search ||
      webhook.hash ||
      !/^\/api\/webhooks\/\d{5,30}\/[a-zA-Z0-9_-]{1,200}$/.test(webhook.pathname)
    )
      throw new Error("Invalid webhook");
  } catch {
    throw new Error("Invalid QA Discord transport configuration");
  }
  return {
    async send(input, signal) {
      try {
        signal.throwIfAborted();
        const response = await options.http(webhook, {
          method: "POST",
          redirect: "error",
          signal,
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ content: input.content, allowed_mentions: { parse: [] } }),
        });
        await response.body?.cancel();
        if (!response.ok) throw new Error("QA Discord request failed");
      } catch {
        throw new Error("QA result delivery failed");
      }
    },
  };
}
