import { expect, it } from "vitest";
import { emailLease } from "./email-lease";
import { leaseVariables } from "./lease-variables";
import type { Lease } from "./ports";
const lease: Lease = {
  id: "id",
  runId: "run",
  actor: "$flow",
  resources: {},
  allocations: [
    {
      actor: "member",
      kind: "email-inbox",
      resource: "mail",
      value: { address: "qa@example.test" },
    },
    {
      actor: "admin",
      kind: "email-inbox",
      resource: "other",
      value: { address: "admin@example.test" },
    },
  ],
};
it("uses the same unique run/actor address in public variables and private stage binding", () => {
  const address = emailLease([lease], "member", "qa-run-one");
  expect(address).toMatch(/^qa\+qa-run-one-[a-f0-9]{8}@example.test$/);
  expect(leaseVariables(lease, undefined, "member", "qa-run-one").email).toEqual({
    inbox: address,
  });
  expect(emailLease([lease], "member", "qa-run-two")).not.toBe(address);
  expect(emailLease([lease], "admin", "qa-run-one")).not.toBe(address);
});
it("rejects missing, shared or ambiguous actor inboxes", () => {
  expect(() => emailLease([lease], "stranger")).toThrow("actor-owned");
  expect(() =>
    emailLease(
      [{ ...lease, allocations: lease.allocations!.map((a) => ({ ...a, actor: "$flow" })) }],
      "member"
    )
  ).toThrow("actor-owned");
  expect(() => emailLease([lease, lease], "member")).toThrow("exactly one");
});
