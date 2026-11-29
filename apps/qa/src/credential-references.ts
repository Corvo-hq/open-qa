import { z } from "zod";
import { publicId } from "./public-id";

export const cloudRuntimeSchema = z.enum(["claude-code", "pi"]);
export type CloudRuntime = z.infer<typeof cloudRuntimeSchema>;
export const secretRefSchema = z
  .string()
  .regex(/^projects\/[a-zA-Z0-9_-]+\/secrets\/[a-zA-Z0-9_-]+\/versions\/(latest|[1-9][0-9]*)$/);
const credentialReferenceSchema = z.strictObject({
  userId: publicId,
  runtime: cloudRuntimeSchema,
  secretRef: secretRefSchema,
  expiresAt: z.number().int().nonnegative().max(8_640_000_000_000_000).nullable(),
});
export type CredentialReference = z.infer<typeof credentialReferenceSchema>;
export interface CredentialReferences {
  get(userId: string, runtime: CloudRuntime): Promise<CredentialReference | undefined>;
}
export function parseCredentialReference(input: unknown): CredentialReference {
  const parsed = credentialReferenceSchema.safeParse(input);
  if (!parsed.success) throw new Error("Invalid model credential reference");
  return parsed.data;
}
export function personalSecretName(project: string, userId: string, runtime: CloudRuntime) {
  if (
    !publicId.safeParse(project).success ||
    !publicId.safeParse(userId).success ||
    !cloudRuntimeSchema.safeParse(runtime).success
  )
    throw new Error("Invalid model credential identity");
  return `projects/${project}/secrets/qa-user-${userId}-${runtime}`;
}
export function assertPersonalReference(link: CredentialReference, project: string) {
  if (
    !link.secretRef.startsWith(
      `${personalSecretName(project, link.userId, link.runtime)}/versions/`
    )
  )
    throw new Error("Model credential reference does not match its owner and runtime");
}
