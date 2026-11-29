import { URL } from "node:url";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { exportJWK, generateKeyPair, importJWK, SignJWT } from "jose";
import { z } from "zod";
import { jwtVerifier } from "@corvo/qa/server";

const issuer = "https://identity.example.test";
const audience = "open-qa-self-hosted-example";
const localDatabase = z.url().refine((value) => {
  const url = new URL(value);
  return (
    ["postgres:", "postgresql:"].includes(url.protocol) &&
    ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
    url.pathname === "/open_qa_example" &&
    [...url.searchParams.keys()].every((key) => key === "sslmode") &&
    [null, "disable"].includes(url.searchParams.get("sslmode"))
  );
}, "This synthetic example requires its dedicated loopback PostgreSQL database");
const schema = z
  .object({
    databaseUrl: localDatabase,
    port: z.number().int().min(0).max(65535),
    publicKey: z
      .object({ kty: z.literal("OKP"), crv: z.literal("Ed25519"), x: z.string() })
      .strict(),
  })
  .strict();
export const project = "workshop";

export async function initialize(root, databaseUrl, port = 4100) {
  localDatabase.parse(databaseUrl);
  const { privateKey, publicKey } = await generateKeyPair("EdDSA");
  const config = schema.parse({ databaseUrl, port, publicKey: await exportJWK(publicKey) });
  const tokens = {};
  for (const name of ["operator", "reader"]) {
    tokens[name] = await new SignJWT({ email: `${name}@example.test`, email_verified: true })
      .setProtectedHeader({ alg: "EdDSA" })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(name)
      .setIssuedAt()
      .setExpirationTime("1h")
      .sign(privateKey);
  }
  await mkdir(root, { mode: 0o700 });
  await writeFile(path.join(root, "config.json"), JSON.stringify(config), { mode: 0o600 });
  await writeFile(path.join(root, "tokens.json"), JSON.stringify(tokens), { mode: 0o600 });
}
export async function configuration(root) {
  const config = schema.parse(JSON.parse(await readFile(path.join(root, "config.json"), "utf8")));
  return {
    ...config,
    auth: {
      proxy: {
        verify: jwtVerifier(await importJWK(config.publicKey, "EdDSA"), {
          issuer,
          audience,
          algorithms: ["EdDSA"],
        }),
        users: {
          "operator@example.test": { [project]: ["read", "submit", "cancel"] },
          "reader@example.test": { [project]: ["read"] },
        },
        emailVerification: { [issuer]: { claim: "email_verified" } },
      },
    },
  };
}
