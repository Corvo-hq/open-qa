import { expect, it } from "vitest";
import { compile, parseFlow } from "@corvo/qa-engine";
import { actorPermissions, resolveSystems } from "./system-config";

const resources = {
  "qa-staging-db-readonly": { url: "libsql://fake-db.test", token: "fake-db-token" },
  "qa-testapp-logs-readonly": { project: "qa-testapp", accessToken: "fake-log-token" },
  "qa-github-readonly": { repos: ["qa/testapp"], token: "fake-app-token" },
};
it("resolves only explicitly selected resources and named HTTP secrets", () => {
  expect(
    resolveSystems(
      "staging",
      {
        db: "qa-staging-db-readonly",
        logs: "qa-testapp-logs-readonly",
        github: "qa-github-readonly",
        secrets: { api: "QA_HTTP_TOKEN" },
      },
      { QA_RESOURCES: JSON.stringify(resources), QA_HTTP_TOKEN: "fake-http-token" }
    )
  ).toEqual({
    target: "staging",
    db: resources["qa-staging-db-readonly"],
    logs: resources["qa-testapp-logs-readonly"],
    github: resources["qa-github-readonly"],
    secrets: { api: "fake-http-token" },
  });
  expect(resolveSystems("dev", undefined, { QA_RESOURCES: "invalid and unused" })).toBeUndefined();
});
it("fails closed for prod DB, missing or invalid credentials without echoing values", () => {
  expect(() =>
    resolveSystems(
      "prod",
      { db: "qa-staging-db-readonly" },
      { QA_RESOURCES: JSON.stringify(resources) }
    )
  ).toThrow("DB surface is unavailable on prod");
  for (const env of [
    {},
    { QA_RESOURCES: "secret-invalid-json" },
    { QA_RESOURCES: JSON.stringify({ db: { token: "private-secret", url: "file:///tmp/db" } }) },
  ]) {
    expect(() => resolveSystems("staging", { db: "db" }, env)).toThrow(
      "Invalid or missing system resources"
    );
  }
});
it.each([
  ["db", "qa-staging-db-readonly"],
  ["logs", "qa-testapp-logs-readonly"],
  ["github", "qa-github-readonly"],
] as const)("names the missing %s resource without exposing other values", (surface, key) => {
  const remaining = { ...resources };
  delete remaining[key];
  expect(() =>
    resolveSystems("staging", { [surface]: key }, { QA_RESOURCES: JSON.stringify(remaining) })
  ).toThrow(
    new Error(
      `Invalid or missing system resources: missing resource ${key}; check target.systems and QA_RESOURCES`
    )
  );
});
it.each([
  "private-invalid-json",
  JSON.stringify({
    "qa-staging-db-readonly": { url: "file:///private-db", token: "private-token" },
  }),
])("hides raw parsing and credential validation errors", (inventory) => {
  expect(() =>
    resolveSystems("staging", { db: "qa-staging-db-readonly" }, { QA_RESOURCES: inventory })
  ).toThrow(
    new Error("Invalid or missing system resources; check target.systems and QA_RESOURCES")
  );
});
it("does not grant system tools unless each actor opts in", () => {
  const flow = parseFlow({
    key: "systems",
    name: "Systems",
    story: "Read evidence",
    views: {},
    actors: { alice: { tools: ["db", "logs"] } },
    steps: [{ do: "Check evidence", expect: [{ "db.row": { sql: "SELECT 1", equals: 1 } }] }],
  });
  const allowed = actorPermissions(compile(flow));
  expect(allowed.alice).toEqual(expect.arrayContaining(["db_query", "logs_query"]));
  expect(allowed.alice).not.toContain("github_read");
  delete flow.actors.alice!.tools;
  expect(actorPermissions(compile(flow)).alice).not.toContain("db_query");
});

it("retains Telegram, Discord and explicit system permissions in the same lane", () => {
  const plan = compile(
    parseFlow({
      key: "telegram-systems",
      name: "Telegram systems",
      story: "Inspect evidence",
      actors: { alice: { views: ["tg", "chat"], tools: ["http"] } },
      views: { tg: { surface: "telegram" }, chat: { surface: "discord", chat: "456" } },
      steps: [{ do: "Read messages" }],
    })
  );
  expect(actorPermissions(plan).alice).toEqual(
    expect.arrayContaining(["telegram_send", "telegram_read", "discord_read", "http_request"])
  );
});

it("combines Discord view permissions with explicit system tools per lane", () => {
  const allowed = actorPermissions(
    compile(
      parseFlow({
        key: "mixed-surfaces",
        name: "Mixed surfaces",
        story: "Read independent evidence",
        views: { chat: { surface: "discord", chat: "456" }, web: { surface: "web" } },
        actors: {
          alice: { views: ["chat"], tools: ["db"] },
          bob: { views: ["web"], tools: ["logs"] },
        },
        steps: [
          { actor: "alice", do: "Read card" },
          { actor: "bob", do: "Read logs" },
        ],
      })
    )
  );
  expect(allowed.alice).toEqual(
    expect.arrayContaining(["discord_read", "discord_wait_for", "discord_open_button", "db_query"])
  );
  expect(allowed.alice).not.toContain("logs_query");
  expect(allowed.bob).toContain("logs_query");
  for (const tool of ["discord_read", "discord_wait_for", "discord_open_button", "db_query"])
    expect(allowed.bob).not.toContain(tool);
});

it.each(["none", "tool", "expect", "wait_for"])(
  "requires a configured target DB only for a flow that uses it: %s",
  (usage) => {
    const plan = compile(
      parseFlow({
        key: "db-demand",
        name: "DB demand",
        story: "Check optional DB",
        views: {},
        actors: { alice: { ...(usage === "tool" ? { tools: ["db"] } : {}) } },
        steps: [
          {
            do: "Check",
            ...(usage === "expect"
              ? { expect: [{ "db.row": { sql: "SELECT 1", equals: 1 } }] }
              : {}),
            ...(usage === "wait_for"
              ? { wait_for: { "db.row": { sql: "SELECT 1", equals: 1 } } }
              : {}),
          },
        ],
      })
    );
    if (usage === "none") {
      expect(resolveSystems("staging", { db: "qa-staging-db-readonly" }, {}, plan)).toEqual({
        target: "staging",
      });
      expect(
        resolveSystems(
          "staging",
          { db: "qa-staging-db-readonly" },
          { QA_RESOURCES: JSON.stringify(resources) },
          plan
        )
      ).not.toHaveProperty("db");
      expect(() => resolveSystems("prod", { db: "qa-staging-db-readonly" }, {}, plan)).toThrow(
        "DB surface is unavailable on prod"
      );
    } else {
      expect(() => resolveSystems("staging", { db: "qa-staging-db-readonly" }, {}, plan)).toThrow(
        "Invalid or missing system resources"
      );
      expect(
        resolveSystems(
          "staging",
          { db: "qa-staging-db-readonly" },
          { QA_RESOURCES: JSON.stringify(resources) },
          plan
        )
      ).toHaveProperty("db", resources["qa-staging-db-readonly"]);
    }
  }
);

it("grants email tools only to lanes with an email view", () => {
  const allowed = actorPermissions(
    compile(
      parseFlow({
        key: "email-permissions",
        name: "Email permissions",
        story: "Read private invitations",
        views: { mail: { surface: "email" }, web: { surface: "web" } },
        actors: { alice: { views: ["web"] }, bob: { views: ["mail", "web"] } },
        steps: [
          { actor: "alice", do: "Send invite" },
          { actor: "bob", do: "Read invite" },
        ],
      })
    )
  );
  expect(allowed.bob).toEqual(expect.arrayContaining(["email_read", "email_open_link"]));
  expect(allowed.alice).not.toContain("email_read");
  expect(allowed.alice).not.toContain("email_open_link");
});
