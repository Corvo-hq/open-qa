import { createHash, timingSafeEqual } from "node:crypto";

export type Principal = { role: "conductor" } | { role: "actor"; actor: string };

function digest(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

// Compares fixed-length digests in constant time and checks every entry, so
// neither the token's length nor which entry matched changes the work done.
export function createAuthenticator(tokens: {
  conductorToken: string;
  actorTokens: Readonly<Record<string, string>>;
}): (authorization: string | undefined) => Principal | undefined {
  const principals: { digest: Buffer; principal: Principal }[] = [
    { digest: digest(tokens.conductorToken), principal: { role: "conductor" } },
    ...Object.entries(tokens.actorTokens).map(([actor, token]) => ({
      digest: digest(token),
      principal: { role: "actor" as const, actor },
    })),
  ];
  return (authorization) => {
    const token = authorization?.match(/^Bearer (.+)$/)?.[1];
    if (token === undefined) return undefined;
    const presented = digest(token);
    let found: Principal | undefined;
    for (const entry of principals) {
      if (timingSafeEqual(entry.digest, presented)) found = entry.principal;
    }
    return found;
  };
}
