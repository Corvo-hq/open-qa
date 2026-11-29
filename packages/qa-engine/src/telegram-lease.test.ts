import { expect, it } from "vitest";
import type { Lease } from "./ports";
import { telegramLease } from "./telegram-lease";
import { leaseVariables } from "./lease-variables";

it("selects the actor's bot and shared group without putting credentials in public variables", () => {
  const lease: Lease = {
    id: "lease",
    runId: "run",
    actor: "alice",
    resources: {},
    allocations: [
      {
        actor: "alice",
        kind: "telegram-user",
        resource: "qa-bot",
        value: { token: "private-token", username: "qa_bot" },
      },
      { actor: "$flow", kind: "telegram-group", resource: "qa-group", value: { chatId: "-10" } },
      {
        actor: "bob",
        kind: "telegram-user",
        resource: "other-bot",
        value: { token: "foreign-token" },
      },
    ],
  };
  expect(telegramLease([lease], "alice")).toEqual({ token: "private-token", chatId: "-10" });
  expect(JSON.stringify(leaseVariables(lease, undefined, "alice"))).not.toContain("token");
  expect(() => telegramLease([{ ...lease, allocations: [] }], "alice")).toThrow("requires leased");
});

it("rejects credentials belonging to another actor in legacy leases", () => {
  const foreign: Lease = {
    id: "foreign",
    runId: "run",
    actor: "bob",
    resources: { "qa-1": { token: "foreign-token", chatId: "-10" } },
  };
  expect(() => telegramLease([foreign], "alice")).toThrow("requires leased");
});

it("never borrows unrelated token resources or combines legacy objects", () => {
  const lease: Lease = {
    id: "lease",
    runId: "run",
    actor: "alice",
    resources: {
      github: { token: "github-private-token" },
      group: { chatId: -10 },
    },
  };
  expect(() => telegramLease([lease], "alice")).toThrow("requires leased");
  lease.resources.qa = { username: "qa_bot", token: "telegram-private-token", chatId: -20 };
  expect(telegramLease([lease], "alice")).toEqual({ token: "telegram-private-token", chatId: -20 });
});

it("lets a view's own chat stand in for the group, as a DM resource has none", () => {
  const lease: Lease = {
    id: "lease",
    runId: "run",
    actor: "alice",
    resources: {
      "qa-report-dm": { email: "a@example.test", username: "qa_bot", token: "dm-private-token" },
    },
  };
  expect(() => telegramLease([lease], "alice")).toThrow("requires leased");
  expect(telegramLease([lease], "alice", "@sample_bot")).toEqual({
    token: "dm-private-token",
    chatId: "@sample_bot",
  });
  expect(() => telegramLease([lease], "alice", "")).toThrow("requires leased");
  lease.resources.github = { username: "octo", token: "github-private-token" };
  expect(telegramLease([lease], "alice", "@sample_bot").token).toBe("dm-private-token");
  delete lease.resources["qa-report-dm"];
  expect(() => telegramLease([lease], "alice", "@sample_bot")).toThrow("requires leased");
});

it("keeps choosing the one group resource when a view chat is set and a DM bot is also leased", () => {
  const lease: Lease = {
    id: "lease",
    runId: "run",
    actor: "alice",
    resources: {
      group: { username: "group_bot", token: "group-private-token", chatId: -20 },
      dm: { username: "dm_bot", token: "dm-private-token" },
    },
  };
  expect(telegramLease([lease], "alice", -20)).toEqual({
    token: "group-private-token",
    chatId: -20,
  });
});
