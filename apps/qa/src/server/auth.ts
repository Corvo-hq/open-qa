import { createHash } from "node:crypto";
import {
  createRemoteJWKSet,
  jwtVerify,
  errors,
  type JWTVerifyGetKey,
  type JWTVerifyOptions,
  type CryptoKey,
} from "jose";
import { z } from "zod";
import { backend, ServerFailure } from "./errors";

export type Permission = "read" | "submit" | "cancel" | "credentials" | "publish" | "review";
export type Grants = Readonly<Record<string, readonly Permission[]>>;
export type Principal = {
  id: string;
  kind: "human" | "github" | "google";
  grants: Grants;
  expiresAt: number;
};
export type VerifyIdentity = (token: string) => Promise<unknown>;
export interface AuthPolicy {
  proxy?: {
    verify: VerifyIdentity;
    users: Readonly<Record<string, Grants>>;
    emailVerification: Readonly<Record<string, { claim: string } | { verifiedByIssuer: true }>>;
  };
  github?: { verify: VerifyIdentity; workflows: Readonly<Record<string, Grants>> };
  google?: { verify: VerifyIdentity; subjects: Readonly<Record<string, Grants>> };
}
const claimsSchema = z
  .object({
    iss: z.string().min(1),
    sub: z.string().min(1),
    exp: z
      .number()
      .positive()
      .refine((value) => value * 1000 > Date.now()),
  })
  .passthrough();
export function jwtVerifier(
  key: CryptoKey | JWTVerifyGetKey,
  options: JWTVerifyOptions
): VerifyIdentity {
  if (!options.issuer || !options.audience)
    throw new Error("Identity issuer and audience are required");
  return async (token) =>
    (
      await jwtVerify(token, key, {
        ...options,
        requiredClaims: ["iss", "sub", "aud", "exp"],
        algorithms: options.algorithms ?? ["RS256"],
      })
    ).payload;
}
export function remoteVerifier(
  jwks: string,
  issuer: string,
  audience: string,
  algorithms = ["RS256"]
) {
  const url = new URL(jwks);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Invalid identity key endpoint");
  const keys = createRemoteJWKSet(url);
  return jwtVerifier((header, token) => backend("identity-keys", () => keys(header, token)), {
    issuer,
    audience,
    algorithms,
  });
}
export async function authenticate(request: Request, policy: AuthPolicy): Promise<Principal> {
  let dependencyFailure: ServerFailure | undefined;
  try {
    const proxy = request.headers.get("cf-access-jwt-assertion");
    const authorization = request.headers.get("authorization");
    if (!!proxy === !!authorization) throw new Error();
    if (proxy && policy.proxy) {
      if (proxy.length > 32768) throw new Error();
      const claims = claimsSchema
        .extend({ email: z.email() })
        .parse(await verify(policy.proxy.verify, proxy));
      const emailPolicy = Object.hasOwn(policy.proxy.emailVerification, claims.iss)
        ? policy.proxy.emailVerification[claims.iss]
        : undefined;
      if (!emailPolicy || ("claim" in emailPolicy && claims[emailPolicy.claim] !== true))
        throw new Error();
      const grants = Object.hasOwn(policy.proxy.users, claims.email)
        ? policy.proxy.users[claims.email]
        : undefined;
      if (!grants) throw new Error();
      return {
        id: identityId(claims.iss, claims.sub),
        kind: "human",
        grants,
        expiresAt: claims.exp * 1000,
      };
    }
    const token = /^Bearer ([^\s,]+)$/.exec(authorization ?? "")?.[1];
    if (!token || token.length > 32768) throw new Error();
    if (policy.github) {
      try {
        const claims = claimsSchema
          .extend({ repository: z.string(), workflow_ref: z.string(), ref: z.string() })
          .parse(await verify(policy.github.verify, token));
        const grants = Object.hasOwn(policy.github.workflows, claims.workflow_ref)
          ? policy.github.workflows[claims.workflow_ref]
          : undefined;
        if (
          !grants ||
          !claims.workflow_ref.startsWith(`${claims.repository}/.github/workflows/`) ||
          !claims.workflow_ref.endsWith(`@${claims.ref}`)
        )
          throw new Error();
        return {
          id: identityId(claims.iss, claims.sub),
          kind: "github",
          grants,
          expiresAt: claims.exp * 1000,
        };
      } catch (error) {
        if (error instanceof ServerFailure) dependencyFailure = error;
        /* A bearer may instead be the separately trusted Scheduler identity. */
      }
    }
    if (policy.google) {
      const claims = claimsSchema.parse(await verify(policy.google.verify, token));
      if ("repository" in claims || "workflow_ref" in claims) throw new Error();
      const grants = Object.hasOwn(policy.google.subjects, claims.sub)
        ? policy.google.subjects[claims.sub]
        : undefined;
      if (!grants) throw new Error();
      return {
        id: identityId(claims.iss, claims.sub),
        kind: "google",
        grants,
        expiresAt: claims.exp * 1000,
      };
    }
  } catch (error) {
    throw error instanceof ServerFailure
      ? error
      : (dependencyFailure ?? new ServerFailure("identity-rejected"));
  }
  throw dependencyFailure ?? new ServerFailure("identity-rejected");
}
async function verify(verifier: VerifyIdentity, token: string) {
  try {
    return await verifier(token);
  } catch (error) {
    if (error instanceof ServerFailure || error instanceof errors.JOSEError) throw error;
    throw new ServerFailure("identity-verifier");
  }
}
export function validateProjectGrants(
  policy: AuthPolicy,
  projects: Readonly<Record<string, unknown>>
) {
  for (const identities of [policy.proxy?.users, policy.github?.workflows, policy.google?.subjects])
    for (const grants of Object.values(identities ?? {}))
      for (const project of Object.keys(grants))
        if (!Object.hasOwn(projects, project))
          throw new Error("Identity grant references an unconfigured QA project");
}
function identityId(issuer: string, subject: string) {
  return createHash("sha256")
    .update(JSON.stringify([issuer, subject]))
    .digest("hex");
}
