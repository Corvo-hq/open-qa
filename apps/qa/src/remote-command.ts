import { resolve } from "node:path";
import { loadConfig } from "./flow-loader";
import { confirmRunEstimate, type BudgetPrompt } from "./budget-confirmation";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  batchDtoSchema,
  runUsageSchema,
  serverIdSchema,
  credentialConnectSchema,
  credentialDtoSchema,
  submitBatchSchema,
} from "@corvo/qa-engine/protocol";
import { readRunContext } from "./result-trace";
import type { RunOptions } from "./run-command";

export interface RemoteOptions {
  server?: string;
  project?: string;
  idempotencyKey?: string;
}
export class QaRemoteError extends Error {
  constructor(readonly status: number) {
    super(`QA server rejected request (${status})`);
  }
}
export class QaRemoteClient {
  private readonly base: URL;
  constructor(
    options: RemoteOptions,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly request: typeof fetch = fetch
  ) {
    const project = serverIdSchema.safeParse(options.project ?? env.QA_PROJECT_ID);
    let base: URL;
    try {
      base = new URL(options.server ?? env.QA_SERVER_URL ?? "");
    } catch {
      throw new Error("Configure QA_SERVER_URL or --server");
    }
    if (!project.success) throw new Error("Configure QA_PROJECT_ID or --project");
    if (
      (base.protocol !== "https:" &&
        !(
          base.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(base.hostname)
        )) ||
      base.username ||
      base.password ||
      base.search ||
      base.hash
    )
      throw new Error("QA server requires HTTPS or loopback HTTP");
    base.pathname = `${base.pathname.replace(/\/$/, "")}/projects/${project.data}`;
    this.base = base;
  }
  async call(
    path: string,
    method = "GET",
    body?: unknown,
    key?: string,
    signal?: AbortSignal
  ): Promise<unknown> {
    const token = this.env.QA_IDENTITY_TOKEN;
    if (!token || /\s/.test(token))
      throw new Error("Configure QA_IDENTITY_TOKEN from the trusted identity provider");
    const mode = this.env.QA_IDENTITY_KIND ?? "proxy";
    if (mode !== "proxy" && mode !== "bearer")
      throw new Error("QA_IDENTITY_KIND must be proxy or bearer");
    const headers: Record<string, string> = {
      "X-QA-Request": "1",
      "Content-Type": "application/json",
      ...(mode === "proxy"
        ? { "CF-Access-JWT-Assertion": token }
        : { Authorization: `Bearer ${token}` }),
    };
    if (key) headers["Idempotency-Key"] = key;
    let response: Response;
    try {
      response = await this.request(`${this.base.href}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
          : AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error("QA server request failed; retry with the same idempotency key");
    }
    if (!response.ok) throw new QaRemoteError(response.status);
    try {
      return await response.json();
    } catch {
      throw new Error("Invalid QA server response");
    }
  }
}
export async function remoteRunCommand(
  flow: string,
  options: RunOptions & RemoteOptions,
  deps: BudgetPrompt & { client?: QaRemoteClient; output?: (line: string) => void } = {}
) {
  if (options.headed || options.level || options.persona || options.tag)
    throw new Error("Remote runs use published flow IDs and server configuration");
  if (options.agentAt && options.agentAt !== "stage")
    throw new Error("QA server agents must run at stage");
  if (options.modelAccess && !["personal", "team"].includes(options.modelAccess))
    throw new Error("Remote model access must be personal or team");
  const request = submitBatchSchema.parse({
    flows: [flow],
    runContext: await readRunContext(options.runContext),
    target: options.target ?? "local",
    runtime: options.runtime ?? "claude-code",
    modelAccess: options.modelAccess === "team" ? "team" : "personal",
    retries: options.retries ?? 1,
  });
  const output = deps.output ?? console.log;
  const client = deps.client ?? new QaRemoteClient(options);
  const config = await loadConfig(resolve(options.root ?? ".qa"));
  await confirmRunEstimate({
    thresholds: config.confirmAbove,
    ...deps,
    flows: request.flows,
    recentUsage: async (flow) => {
      try {
        return z
          .object({ samples: z.array(runUsageSchema).max(5) })
          .parse(await client.call(`/usage?flow=${encodeURIComponent(flow)}`)).samples;
      } catch (error) {
        if (error instanceof QaRemoteError && [404, 503].includes(error.status)) return [];
        throw error;
      }
    },
    subscription: request.modelAccess === "personal" && request.runtime === "claude-code",
    acceptEstimate: options.acceptEstimate,
    attempts: request.retries + 1,
  });
  const key = options.idempotencyKey ?? randomUUID();
  // Print before dispatch so a lost response can be retried without another batch.
  output(`Idempotency key: ${key}`);
  const result = batchDtoSchema.parse(await client.call("/batches", "POST", request, key));
  output(`Batch queued: ${result.id}`);
  return 0;
}
export async function authCommand(
  action: "connect" | "status" | "revoke",
  kind: string | undefined,
  options: RemoteOptions & { runtime?: string; expiresAt?: string },
  deps: {
    client?: QaRemoteClient;
    input?: () => Promise<string>;
    output?: (line: string) => void;
  } = {}
) {
  const client = deps.client ?? new QaRemoteClient(options);
  const output = deps.output ?? console.log;
  if (action === "status") {
    const response = z
      .object({ credentials: z.array(credentialDtoSchema) })
      .parse(await client.call("/credentials"));
    output(
      response.credentials.length
        ? response.credentials.map((link) => `${link.id}: ${link.state}`).join("\n")
        : "No personal credentials connected"
    );
  } else if (action === "revoke") {
    const runtime = z.enum(["claude-code", "pi"]).safeParse(kind);
    if (!runtime.success) throw new Error("Revoke requires a runtime: claude-code or pi");
    await client.call(`/credentials/${runtime.data}`, "DELETE");
    output("Personal credential revoked");
  } else {
    const runtime = options.runtime ?? (kind === "claude" ? "claude-code" : "pi");
    const token = (await (deps.input ?? readToken)()).trim();
    const input = credentialConnectSchema.safeParse({
      kind,
      runtime,
      token,
      expiresAt: options.expiresAt ? Date.parse(options.expiresAt) : null,
    });
    if (!input.success) throw new Error("Invalid credential kind, runtime, expiry or token");
    await client.call("/credentials", "POST", input.data);
    output("Personal credential connected");
  }
  return 0;
}
async function readToken() {
  if (process.stdin.isTTY)
    throw new Error("Pipe the credential to stdin; do not put it in command arguments");
  let value = "";
  for await (const chunk of process.stdin) {
    value += String(chunk);
    if (value.length > 65536) throw new Error("Credential exceeds size limit");
  }
  return value;
}
