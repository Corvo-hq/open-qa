import { describe, expect, it } from "vitest";
import { generateKeyPair, SignJWT } from "jose";
import { authenticate, jwtVerifier, validateProjectGrants, type AuthPolicy } from "./auth";

const keys = await generateKeyPair("RS256");
const issuer = "https://issuer.example.test";
const verifier = jwtVerifier(keys.publicKey, { issuer, audience: "qa", algorithms: ["RS256"] });
const policy: AuthPolicy = {
  proxy: {
    verify: verifier,
    emailVerification: { [issuer]: { claim: "email_verified" } },
    users: { "alice@example.test": { demo: ["read", "submit", "credentials"] } },
  },
  github: {
    verify: verifier,
    workflows: {
      "example/product/.github/workflows/qa.yml@refs/heads/main": {
        demo: ["read", "submit", "publish"],
      },
    },
  },
  google: { verify: verifier, subjects: { scheduler: { demo: ["submit"] } } },
};
async function token(claims: Record<string, unknown> = {}, expired = false) {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(issuer)
    .setAudience("qa")
    .setSubject("scheduler")
    .setIssuedAt()
    .setExpirationTime(expired ? "-1h" : "1h")
    .sign(keys.privateKey);
}
const request = (headers: Record<string, string>) => new Request("https://qa.test", { headers });
describe("trusted QA principals", () => {
  it("uses issuer-specific email verification policy and fails closed for an unconfigured issuer", async () => {
    const assertion = request({
      "cf-access-jwt-assertion": await token({ email: "alice@example.test" }),
    });
    const trusted: AuthPolicy = {
      proxy: {
        ...policy.proxy!,
        emailVerification: { [issuer]: { verifiedByIssuer: true } },
      },
    };
    expect((await authenticate(assertion, trusted)).kind).toBe("human");
    const rejectedPolicies: NonNullable<AuthPolicy["proxy"]>["emailVerification"][] = [
      {},
      { "https://other.test": { verifiedByIssuer: true as const } },
      { [issuer]: { claim: "confirmed" } },
    ];
    for (const emailVerification of rejectedPolicies)
      await expect(
        authenticate(assertion, { proxy: { ...policy.proxy!, emailVerification } })
      ).rejects.toThrow("Unauthorized");
    const custom = request({
      "cf-access-jwt-assertion": await token({ email: "alice@example.test", confirmed: true }),
    });
    expect(
      (
        await authenticate(custom, {
          proxy: { ...policy.proxy!, emailVerification: { [issuer]: { claim: "confirmed" } } },
        })
      ).kind
    ).toBe("human");
    await expect(
      authenticate(
        request({
          "cf-access-jwt-assertion": await token({
            email: "alice@example.test",
            email_verified: false,
          }),
        }),
        policy
      )
    ).rejects.toThrow("Unauthorized");
  });
  it("rejects grants for unconfigured projects during composition", () => {
    expect(() => validateProjectGrants(policy, { demo: {} })).not.toThrow();
    for (const auth of [
      { proxy: policy.proxy },
      { github: policy.github },
      { google: policy.google },
    ])
      expect(() => validateProjectGrants(auth, { ghost: {} })).toThrow("unconfigured QA project");
  });
  it("rejects missing, forged, expired and ambiguous credentials without echoing tokens", async () => {
    for (const headers of [
      {},
      { "x-user-email": "alice@example.test" },
      { authorization: "Bearer secret-sentinel" },
      { authorization: `Bearer ${await token({}, true)}` },
      { authorization: `Bearer ${await token()}`, "cf-access-jwt-assertion": await token() },
    ] as Record<string, string>[]) {
      await expect(authenticate(request(headers), policy)).rejects.toThrow("Unauthorized");
    }
  });
  it("accepts a verified proxy email and rejects unsigned/unverified or unknown email", async () => {
    const user = await authenticate(
      request({
        "cf-access-jwt-assertion": await token({
          email: "alice@example.test",
          email_verified: true,
        }),
      }),
      policy
    );
    expect(user.kind).toBe("human");
    expect(user.grants.demo).toContain("credentials");
    for (const claims of [
      { email: "alice@example.test" },
      { email: "bob@example.test", email_verified: true },
    ])
      await expect(
        authenticate(request({ "cf-access-jwt-assertion": await token(claims) }), policy)
      ).rejects.toThrow("Unauthorized");
  });
  it("pins GitHub repo, workflow and ref, rejecting another repo and PR head", async () => {
    const workflow = "example/product/.github/workflows/qa.yml@refs/heads/main";
    const claims = {
      repository: "example/product",
      workflow_ref: workflow,
      ref: "refs/heads/main",
    };
    expect(
      (await authenticate(request({ authorization: `Bearer ${await token(claims)}` }), policy)).kind
    ).toBe("github");
    for (const override of [
      { repository: "attacker/product" },
      { workflow_ref: workflow.replace("main", "evil") },
      { ref: "refs/pull/1/merge" },
    ])
      await expect(
        authenticate(
          request({ authorization: `Bearer ${await token({ ...claims, ...override })}` }),
          policy
        )
      ).rejects.toThrow("Unauthorized");
  });
  it("pins Google subject and rejects invalid audience or signature", async () => {
    expect(
      (await authenticate(request({ authorization: `Bearer ${await token()}` }), policy)).kind
    ).toBe("google");
    const wrong = await new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer(issuer)
      .setSubject("scheduler")
      .setAudience("other")
      .setExpirationTime("1h")
      .sign(keys.privateKey);
    await expect(
      authenticate(request({ authorization: `Bearer ${wrong}` }), policy)
    ).rejects.toThrow("Unauthorized");
    await expect(
      authenticate(request({ authorization: `Bearer ${(await token()).slice(0, -4)}abcd` }), policy)
    ).rejects.toThrow("Unauthorized");
  });
});
