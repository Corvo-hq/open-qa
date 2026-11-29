import { z } from "zod";
import type { CredentialRequest, CredentialResolver, SecretRedactor } from "@corvo/qa-engine";
import type { ModelAccess } from "@corvo/qa-engine/protocol";
import {
  assertPersonalReference,
  cloudRuntimeSchema,
  parseCredentialReference,
  secretRefSchema,
  type CredentialReferences,
  type CloudRuntime,
} from "../credential-references";
import { publicId } from "../public-id";

export interface SecretManagerReader {
  access(secretRef: string): Promise<string>;
}
// The worker supplies this from its stored run and authenticated principal,
// never from a flow, actor name or client-selected credential owner.
export type CloudRunIdentity = z.infer<typeof identitySchema>;
export interface CloudCredentialOptions {
  identity: CloudRunIdentity;
  credentials: CredentialReferences;
  secrets: SecretManagerReader;
  redactor: Pick<SecretRedactor, "add">;
  secretProject: string;
  team: { secretRef: string; baseUrl: string };
  now?: () => number;
}
const tokenSchema = z
  .string()
  .min(1)
  .max(65_536)
  .regex(/^[!-~]+$/);
const personalPayloadSchema = z.strictObject({
  kind: z.enum(["claude", "anthropic-key", "openai-key"]),
  token: tokenSchema,
});
const identitySchema = z.strictObject({
  trigger: z.enum(["deployment", "schedule", "pr-label", "developer"]),
  createdBy: publicId.optional(),
  requestedBy: publicId.optional(),
  modelAccess: z.enum(["personal", "team"]).optional(),
});
export class SecretManagerCredentialResolver implements CredentialResolver {
  private readonly identity: CloudRunIdentity;
  private readonly team: CloudCredentialOptions["team"];
  constructor(private readonly options: CloudCredentialOptions) {
    const identity = identitySchema.safeParse(options.identity);
    const endpoint = z.url().safeParse(options.team.baseUrl);
    const url = endpoint.success ? new URL(endpoint.data) : undefined;
    if (
      !identity.success ||
      !publicId.safeParse(options.secretProject).success ||
      !secretRefSchema.safeParse(options.team.secretRef).success ||
      !options.team.secretRef.startsWith(`projects/${options.secretProject}/secrets/`) ||
      !url ||
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      throw new Error("Invalid cloud model credential configuration");
    this.identity = identity.data;
    this.team = { ...options.team };
  }
  async resolve(request: CredentialRequest): Promise<ModelAccess> {
    if (request.access?.mode === "env")
      throw new Error("Cloud credentials cannot be overridden by actor access");
    if (
      request.purpose === "judge" ||
      request.purpose === "reviewer" ||
      request.purpose === "classifier" ||
      request.purpose === "draft"
    )
      return this.resolveTeam("pi");
    if (request.runtime === "codex")
      throw new Error(
        "ChatGPT subscription login is supported only on local-host; cloud Codex login is not supported"
      );
    const runtime = cloudRuntimeSchema.safeParse(request.runtime);
    if (!runtime.success) throw new Error("Unsupported cloud model runtime");
    const { trigger, createdBy, requestedBy, modelAccess } = this.identity;
    if (trigger === "developer" && (!createdBy || createdBy !== requestedBy))
      throw new Error("Personal run owner must match the authenticated developer");
    if (trigger !== "developer" || modelAccess === "team") return this.resolveTeam(runtime.data);
    let input: unknown;
    try {
      input = await this.options.credentials.get(createdBy!, runtime.data);
    } catch {
      throw new Error("Cloud model credential lookup failed");
    }
    if (!input)
      throw new Error(
        "No personal model account linked; run auth connect or use --model-access team"
      );
    const link = parseCredentialReference(input);
    if (link.userId !== createdBy || link.runtime !== runtime.data)
      throw new Error("Model credential owner or runtime does not match the run");
    assertPersonalReference(link, this.options.secretProject);
    if (link.expiresAt !== null && link.expiresAt <= (this.options.now ?? Date.now)())
      throw new Error("Personal model credential expired; run auth connect again");
    const raw = await this.read(link.secretRef);
    let payload: unknown;
    try {
      payload = JSON.parse(raw);
    } catch {
      throw new Error("Invalid personal model credential");
    }
    // Register even malformed candidates before reporting a safe validation error.
    if (
      payload &&
      typeof payload === "object" &&
      "token" in payload &&
      typeof payload.token === "string"
    )
      this.options.redactor.add([payload.token]);
    const parsed = personalPayloadSchema.safeParse(payload);
    if (
      !parsed.success ||
      (runtime.data === "claude-code" && parsed.data.kind === "openai-key") ||
      (runtime.data === "pi" && parsed.data.kind === "claude")
    )
      throw new Error("Invalid personal model credential");
    const { kind, token } = parsed.data;
    const key =
      kind === "claude"
        ? "CLAUDE_CODE_OAUTH_TOKEN"
        : kind === "anthropic-key"
          ? "ANTHROPIC_API_KEY"
          : "OPENAI_API_KEY";
    return { mode: "env", env: { [key]: token } };
  }
  private async resolveTeam(runtime: CloudRuntime): Promise<ModelAccess> {
    const token = await this.read(this.team.secretRef);
    if (!tokenSchema.safeParse(token).success) throw new Error("Invalid team model credential");
    return {
      mode: "env",
      env:
        runtime === "claude-code"
          ? { ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: this.team.baseUrl }
          : { OPENAI_API_KEY: token, OPENAI_BASE_URL: this.team.baseUrl },
    };
  }
  private async read(secretRef: string) {
    let value: string;
    try {
      value = await this.options.secrets.access(secretRef);
    } catch {
      throw new Error("Cloud model credential resolution failed");
    }
    this.options.redactor.add([value]);
    return value;
  }
}
