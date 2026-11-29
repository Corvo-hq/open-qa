import { describe, expect, it, vi } from "vitest";
import { assertBlackBox, buildDraftInput, generateDraft } from "./draft";
import type { AgentRuntime, AgentStartOptions } from "./ports";
import { flowSchema } from "./flow";

const issue = {
  number: 1065,
  title: "Let visitors sign in",
  body: "## Acceptance criteria\n- [ ] Visitor sees Welcome after sign in\n- [ ] The session survives refresh",
};
const flow = {
  key: "issue-1065",
  name: "Sign in",
  story: "A visitor wants to sign in and retain their session.",
  actors: { visitor: { kind: "user", views: ["page"] } },
  views: { page: { surface: "testapp", owner: "visitor", start: "http://localhost:3000" } },
  steps: [
    {
      id: "login",
      actor: "visitor",
      do: "Sign in",
      expect: [{ "web.visible": { text: "Welcome" } }],
    },
  ],
};
const plan = {
  journeys: [{ actor: "Visitor", goal: "Sign in", success: "Welcome is shown", ac: ["AC1"] }],
};
const generated = {
  yaml: "fixture",
  coverage: [
    { ac: "AC1", checks: [{ step: "login", kind: "expect", index: 0 }] },
    { ac: "AC2", checks: [], reason: "Needs a refresh journey" },
  ],
};
function runtime(outputs: unknown[]) {
  const starts: AgentStartOptions[] = [];
  const inputs: string[] = [];
  const close = vi.fn(async () => {});
  const adapter: AgentRuntime = {
    id: "fake",
    async start(options) {
      starts.push(options);
      const output = outputs.shift();
      return {
        close,
        async *turn(input) {
          inputs.push(input);
          yield { kind: "text", text: JSON.stringify(output) };
          yield { kind: "turn_end", reason: "done" };
        },
      };
    },
  };
  return { adapter, starts, inputs, close };
}
const credentials = {
  resolve: vi.fn(async () => ({ mode: "env" as const, env: { OPENAI_API_KEY: "fake-team-key" } })),
};
const input = () => buildDraftInput(issue, "Pages: Sign in http://localhost:3000");
describe("black-box input", () => {
  it("removes fenced diffs and code before AC extraction and persistence", () => {
    const value = buildDraftInput(
      {
        ...issue,
        body:
          issue.body +
          "\n```diff\n+const secret = implementation();\n```\n~~~ts\nfunction internal() {}\n~~~",
      },
      "Product overview"
    );
    expect(JSON.stringify(value)).not.toMatch(/implementation|internal|secret/);
    expect(value.acceptanceCriteria).toHaveLength(2);
    expect(value.removedBlocks).toBe(2);
  });
  it.each([
    "const implementation = 1;",
    "diff --git a/x b/x\n@@ -1 +1 @@",
    "    return privateData();",
    "<script>secret()</script>",
  ])("rejects unfenced source: %s", (source) => {
    expect(() =>
      buildDraftInput({ ...issue, body: issue.body + "\n" + source }, "Overview")
    ).toThrow(/source code/i);
  });
  it("rejects source in qa.md and missing AC", () => {
    expect(() => buildDraftInput(issue, "export function privateCode() {};")).toThrow(
      /source code/i
    );
    expect(() => buildDraftInput({ ...issue, body: "No criteria" }, "Overview")).toThrow(
      /acceptance criteria/i
    );
  });
});
describe("draft generation", () => {
  it.each(["fixture", ""])(
    "stops after all AC are unmapped with YAML %j, without asking for revised coverage",
    async (yaml) => {
      const coverage = [
        { ac: "AC1", checks: [], reason: "No sign-in page is documented" },
        { ac: "AC2", checks: [], reason: "No refresh journey is documented" },
      ];
      const fake = runtime([plan, { yaml, coverage }, generated]);
      const validate = vi.fn(() => flowSchema.parse(flow));
      await expect(
        generateDraft(input(), {
          runtime: fake.adapter,
          credentials,
          model: "test",
          validate,
        })
      ).rejects.toThrow(
        /^No acceptance criteria are covered; draft not published\. Unmapped: AC1: No sign-in page is documented; AC2: No refresh journey is documented$/
      );
      expect(fake.starts.map((start) => start.actor)).toEqual(["draft-planner", "draft-generator"]);
      expect(fake.inputs).toHaveLength(2);
      expect(fake.close).toHaveBeenCalledTimes(2);
      expect(validate).not.toHaveBeenCalled();
    }
  );
  it("keeps every unmapped AC and its full redacted reason beyond 4000 characters", async () => {
    const value = buildDraftInput(
      {
        ...issue,
        body: `## AC\n${Array.from({ length: 8 }, (_, i) => `- Visitor sees requirement ${i + 1}`).join("\n")}`,
      },
      "Product overview"
    );
    const coverage = value.acceptanceCriteria.map(({ id }) => ({
      ac: id,
      checks: [],
      reason: `${id} has no documented journey. ${"Missing product details. ".repeat(30)}fake-team-key`,
    }));
    const unmapped = { yaml: "", coverage };
    const fake = runtime([plan, unmapped, unmapped, unmapped]);
    await expect(
      generateDraft(value, {
        runtime: fake.adapter,
        credentials,
        model: "test",
        validate: () => flowSchema.parse(flow),
      })
    ).rejects.toMatchObject({
      message: `No acceptance criteria are covered; draft not published. Unmapped: ${coverage.map(({ ac, reason }) => `${ac}: ${reason.replace("fake-team-key", "[redacted]")}`).join("; ")}`,
    });
    expect(fake.starts).toHaveLength(2);
  });
  it("plans before generating, validates coverage, isolates sessions and forces draft", async () => {
    const fake = runtime([plan, generated]);
    const result = await generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse(flow),
    });
    expect(result.flow.status).toBe("draft");
    expect(result.coverage[1]?.reason).toBe("Needs a refresh journey");
    expect(fake.starts.map((s) => s.actor)).toEqual(["draft-planner", "draft-generator"]);
    expect(fake.starts.every((s) => s.toolMode === "none" && s.mcp.url === "")).toBe(true);
    expect(fake.inputs[1]).toContain("journeys");
    expect(fake.close).toHaveBeenCalledTimes(2);
    expect(credentials.resolve).toHaveBeenCalledWith(expect.objectContaining({ purpose: "draft" }));
  });
  it("retries invalid schema/lint and coverage at most three times", async () => {
    const fake = runtime([plan, generated, { ...generated, coverage: [] }, generated]);
    let calls = 0;
    const result = await generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => {
        if (++calls === 1) throw new Error("strict lint failed");
        return flowSchema.parse(flow);
      },
    });
    expect(result.attempts).toBe(3);
    expect(fake.inputs[2]).toContain("strict lint failed");
    const invalid = runtime([plan, generated, generated, generated]);
    await expect(
      generateDraft(input(), {
        runtime: invalid.adapter,
        credentials,
        model: "test",
        validate: () => {
          throw new Error("invalid flow");
        },
      })
    ).rejects.toThrow(/3 attempts.*invalid flow/);
    expect(invalid.close).toHaveBeenCalledTimes(4);
  });
  it("rejects missing team credentials before starting a session", async () => {
    const fake = runtime([]);
    await expect(
      generateDraft(input(), {
        runtime: fake.adapter,
        credentials: { resolve: async () => ({ mode: "inherit-login" }) },
        model: "test",
        validate: () => flowSchema.parse(flow),
      })
    ).rejects.toThrow(/team credentials/i);
    expect(fake.starts).toHaveLength(0);
  });
  it("rejects references to nonexistent checks and never echoes secrets in retries", async () => {
    const fake = runtime([
      plan,
      {
        ...generated,
        coverage: [
          { ac: "AC1", checks: [{ step: "missing", kind: "judge" }] },
          generated.coverage[1],
        ],
      },
      generated,
    ]);
    const result = await generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse(flow),
    });
    expect(result.attempts).toBe(2);
    expect(fake.inputs[2]).toContain("coverage");
  });
});
it("sanitizes again at the public generation boundary and redacts secrets in diagnostics", async () => {
  const fake = runtime([plan, generated, generated]);
  const value = input();
  value.issue.body += "\n```ts\nconst bypass = privateSource;\n```";
  let calls = 0;
  await generateDraft(value, {
    runtime: fake.adapter,
    credentials,
    model: "test",
    validate: () => {
      if (++calls === 1) throw new Error("bad fake-team-key");
      return flowSchema.parse(flow);
    },
  });
  expect(fake.inputs.join()).not.toMatch(/privateSource|fake-team-key/);
  expect(fake.inputs[2]).toContain("[redacted]");
});
it("rejects hooks even when they come from defaults", async () => {
  const fake = runtime([plan, generated, generated, generated]);
  await expect(
    generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse({ ...flow, setup: [{ hook: "internal-fixture" }] }),
    })
  ).rejects.toThrow(/declarative user journeys/);
});
it("closes a session that attempts tools and does not retry transport failures", async () => {
  const close = vi.fn(async () => {});
  const adapter: AgentRuntime = {
    id: "fake",
    async start() {
      return {
        close,
        async *turn() {
          yield { kind: "tool_call", id: "call", tool: "read", args: { path: "source.ts" } };
        },
      };
    },
  };
  await expect(
    generateDraft(input(), {
      runtime: adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse(flow),
    })
  ).rejects.toThrow(/tool-free/);
  expect(close).toHaveBeenCalledOnce();
});
it("does not start a canceled request", async () => {
  const fake = runtime([]);
  await expect(
    generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      signal: AbortSignal.abort(),
      validate: () => flowSchema.parse(flow),
    })
  ).rejects.toThrow();
  expect(fake.starts).toHaveLength(0);
});
describe("requirement prose regressions", () => {
  it.each([
    "Class schedule: shows upcoming sessions",
    "Interface settings: language can be changed",
    "Functionality (beta) is hidden",
    "Function (beta) toggle appears",
    "Let admin: invite members",
    "Const values: shown in table",
    "Show `<button>Save</button>` on screen",
    "Explain ``const value = `label`;`` in the tooltip",
    "Import CSV contacts",
    "Interface language can be changed",
    "Class schedule can be viewed",
    "Let admins invite members by email",
    "Return to the dashboard (after saving)",
    "Select a workspace from the list",
    "Show a <button> label that reads Save",
  ])("accepts %s in titles, AC bullets and qa.md", (text) => {
    const result = buildDraftInput({ number: 42, title: text, body: `## AC\n- ${text}` }, text);
    expect(result.acceptanceCriteria).toEqual([{ id: "AC1", text }]);
  });
  it.each([
    "import { secret } from './private';",
    "class Internal {}",
    "class Internal(Base):",
    "function internal(value) {",
    "const value: string = secret;",
    "let value = 1;",
    "interface Private { value: string }",
    "def internal():",
    "SELECT secret FROM credentials;",
    '<button onclick="internal()">Save</button>',
  ])("still rejects syntax: %s", (text) => {
    expect(() => buildDraftInput({ ...issue, title: text }, "Overview")).toThrow(/source code/);
  });
  it("identifies the original source and line without echoing content", () => {
    const body =
      "## AC\n- Visitors sign in\n```ts\nconst removed = 1;\n```\nconst SECRET_SENTINEL = 1;";
    expect(() => buildDraftInput({ ...issue, body }, "Overview")).toThrow(
      /^issue body line 6: .*source code/
    );
    expect(() => buildDraftInput(issue, "Overview\nconst SECRET_SENTINEL = 1;")).toThrow(
      /^qa.md line 2: .*source code/
    );
  });
  it.each(["Acceptance criteria", "驗收條件", "AC", "Acceptance criteria (AC)", "驗收條件 (AC)"])(
    "selects the real %s heading after AC mapping notes",
    (heading) => {
      const value = buildDraftInput(
        {
          ...issue,
          body: `## AC mapping notes\n- Ignore this mapping\n## ${heading}\n- The real requirement`,
        },
        "Overview"
      );
      expect(value.acceptanceCriteria).toEqual([{ id: "AC1", text: "The real requirement" }]);
    }
  );
});
it("reports accumulated usage across planner and retries, retaining known subtotal when pricing is missing", async () => {
  const fake = runtime([{}, plan, generated, generated]);
  const start = fake.adapter.start.bind(fake.adapter);
  let sessions = 0;
  fake.adapter.start = async (...args) => {
    const session = await start(...args);
    const priced = ++sessions !== 2;
    return {
      close: session.close,
      async *turn(...input: Parameters<typeof session.turn>) {
        yield {
          kind: "usage" as const,
          inputTokens: 10,
          outputTokens: 2,
          cacheReadTokens: 3,
          ...(priced ? { costUsd: 0.25 } : { costUnknown: true as const }),
        };
        yield* session.turn(...input);
      },
    };
  };
  const onUsage = vi.fn();
  let attempts = 0;
  const result = await generateDraft(input(), {
    runtime: fake.adapter,
    credentials,
    model: "test",
    onUsage,
    validate: () => {
      if (++attempts === 1) throw new Error("retry");
      return flowSchema.parse(flow);
    },
  });
  expect(result.usage).toEqual({
    inputTokens: 40,
    outputTokens: 8,
    cacheReadTokens: 12,
    costUsd: 0.75,
    costUnknown: true,
  });
  expect(onUsage).toHaveBeenLastCalledWith(result.usage);
});
it("reports unknown cost when a runtime supplies no usage, including failed drafts", async () => {
  const onUsage = vi.fn();
  const fake = runtime([plan, generated, generated, generated]);
  await expect(
    generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      onUsage,
      validate: () => {
        throw new Error("invalid");
      },
    })
  ).rejects.toThrow(/3 attempts/);
  expect(onUsage).toHaveBeenLastCalledWith({ inputTokens: 0, outputTokens: 0, costUnknown: true });
});
it("uses a ten-minute default and accepts an explicit deadline", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  try {
    for (const timeoutMs of [undefined, 900_000]) {
      const fake = runtime([plan, generated]);
      await generateDraft(input(), {
        runtime: fake.adapter,
        credentials,
        model: "test",
        timeoutMs,
        validate: () => flowSchema.parse(flow),
      });
      expect(timeout).toHaveBeenLastCalledWith(timeoutMs ?? 600_000);
    }
  } finally {
    timeout.mockRestore();
  }
});
it("cancels at the configured deadline, closes the session and reports usage", async () => {
  const close = vi.fn(async () => {});
  const onUsage = vi.fn();
  const adapter: AgentRuntime = {
    id: "fake",
    async start() {
      return {
        close,
        async *turn(_text, signal) {
          await new Promise<void>((resolve) => {
            if (signal?.aborted) resolve();
            else signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          yield { kind: "usage", inputTokens: 4, outputTokens: 1, costUsd: 0.1 };
          yield { kind: "turn_end", reason: "error" };
        },
      };
    },
  };
  await expect(
    generateDraft(input(), {
      runtime: adapter,
      credentials,
      model: "test",
      timeoutMs: 20,
      onUsage,
      validate: () => flowSchema.parse(flow),
    })
  ).rejects.toThrow(/timeout/i);
  expect(close).toHaveBeenCalledOnce();
  expect(onUsage).toHaveBeenLastCalledWith({
    inputTokens: 4,
    outputTokens: 1,
    costUsd: 0.1,
    costUnknown: true,
  });
});
it("reports unknown cost when starting a later model session fails", async () => {
  const fake = runtime([plan]);
  const start = fake.adapter.start.bind(fake.adapter);
  fake.adapter.start = async (...args) => {
    if (args[0].actor === "draft-generator") throw new Error("offline");
    return start(...args);
  };
  const onUsage = vi.fn();
  await expect(
    generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      onUsage,
      validate: () => flowSchema.parse(flow),
    })
  ).rejects.toThrow(/offline/);
  expect(onUsage).toHaveBeenLastCalledWith({ inputTokens: 0, outputTokens: 0, costUnknown: true });
});

it("keeps nested details with their AC and excludes unindented prose and HTML comments", () => {
  const body = `## AC
- Visitors see their schedule
  - Upcoming sessions are visible
    Includes tomorrow
Unrelated note
<!-- A template comment
- Ignore this hidden bullet
-->
- Visitors can switch language
  The selection persists
## Notes
- Not an AC`;
  expect(buildDraftInput({ ...issue, body }, "Overview").acceptanceCriteria).toEqual([
    {
      id: "AC1",
      text: "Visitors see their schedule\n  - Upcoming sessions are visible\n    Includes tomorrow",
    },
    { id: "AC2", text: "Visitors can switch language\n  The selection persists" },
  ]);
});
it("rejects an unclosed fence with its opening line and no content", () => {
  expect(() =>
    buildDraftInput({ ...issue, body: "## AC\n- Visible\n```ts\nSECRET_SENTINEL" }, "Overview")
  ).toThrow(/^issue body line 3: Unclosed code fence/);
});
it("retries planner JSON, schema and black-box validation before generating", async () => {
  for (const invalid of [
    "not an object",
    { journeys: [] },
    { journeys: [{ ...plan.journeys[0], goal: "const secret = 1;" }] },
  ]) {
    const fake = runtime([invalid, plan, generated]);
    const result = await generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse(flow),
    });
    expect(result.plannerAttempts).toBe(2);
    expect(fake.starts.map((s) => s.actor)).toEqual([
      "draft-planner",
      "draft-planner",
      "draft-generator",
    ]);
    expect(JSON.parse(fake.inputs[1]!).diagnostic).toBeTruthy();
    expect(fake.close).toHaveBeenCalledTimes(3);
  }
});
it("bounds planner retries and summarizes schema errors without Zod JSON", async () => {
  const fake = runtime([{}, {}, {}]);
  await expect(
    generateDraft(input(), {
      runtime: fake.adapter,
      credentials,
      model: "test",
      validate: () => flowSchema.parse(flow),
    })
  ).rejects.toThrow(
    /^Draft planner validation failed after 3 attempts: Invalid draft data: journeys:/
  );
  expect(fake.starts).toHaveLength(3);
  expect(fake.inputs.join()).not.toContain('\\"code\\"');
});
it("retries malformed planner JSON with readable feedback", async () => {
  const fake = runtime([plan, plan, generated]);
  const start = fake.adapter.start.bind(fake.adapter);
  let count = 0;
  fake.adapter.start = async (...args) => {
    const session = await start(...args);
    if (++count !== 1) return session;
    return {
      close: session.close,
      async *turn() {
        yield { kind: "text", text: "{broken" };
        yield { kind: "turn_end", reason: "done" };
      },
    };
  };
  const result = await generateDraft(input(), {
    runtime: fake.adapter,
    credentials,
    model: "test",
    validate: () => flowSchema.parse(flow),
  });
  expect(result.plannerAttempts).toBe(2);
  expect(fake.inputs[0]).toContain("Invalid JSON");
});

describe.each(["title", "body", "qa.md", "planner"])("SQL boundary in %s", (location) => {
  it.each([
    [true, "SELECT (select email) FROM users;"],
    [true, "SELECT (select email) FROM users"],
    [true, "SELECT (Select email) FROM users;"],
    [true, "Don't execute this query:\nSELECT email FROM users;\nDon't persist it."],
    [true, "The user's example:\nSELECT email FROM users;\nThe owner's note."],
    [false, "Select the user's language from Settings;"],
    [false, "Don't select anything from the list;"],
    [false, "Select the user's language from Bob's Settings;"],
    [false, "Select language from Settings (it's the default);"],
    [false, 'Select the "Pro" plan from the list;'],
    [false, "Select 'Monthly' from the billing menu;"],
    [true, "Don't use the old menu.\nSELECT email || 'x' FROM users;"],
    [true, "Don't use the old menu.\nSELECT 'x' FROM users;"],
    [true, "Don't use the old menu.\nSELECT email FROM users WHERE name = 'a';"],
    [true, "Don't use the old menu.\nselect count(*) from users where name = 'a';"],
    [true, "Don't use the old menu.\nINSERT INTO users (email) VALUES ('a');"],
    [true, "Don't use the old menu.\nDELETE FROM users WHERE name = 'a';"],
    [true, "It's done.\nSELECT email || 'x' FROM users;"],
    [true, "It's done.\nSELECT 'x' FROM users;"],
    [true, "It's done.\nSELECT email FROM users WHERE name = 'a';"],
    [true, "It's done.\nselect count(*) from users where name = 'a';"],
    [true, "It's done.\nINSERT INTO users (email) VALUES ('a');"],
    [true, "It's done.\nDELETE FROM users WHERE name = 'a';"],
    [true, "Users can't edit.\nSELECT email || 'x' FROM users;"],
    [true, "Users can't edit.\nSELECT 'x' FROM users;"],
    [true, "Users can't edit.\nSELECT email FROM users WHERE name = 'a';"],
    [true, "Users can't edit.\nselect count(*) from users where name = 'a';"],
    [true, "Users can't edit.\nINSERT INTO users (email) VALUES ('a');"],
    [true, "Users can't edit.\nDELETE FROM users WHERE name = 'a';"],
    [true, "Don't use the old menu.\nSELECT email FROM users;"],
    [true, "Don't use the old menu.\n\nSELECT 'x' FROM users;"],
    [true, "select 'a from b', count(*) from users;"],
    [false, "select 'hello from world' from users;"],
    [false, 'select "hello from world" from users;'],
    [true, "SELECT ';' FROM users;"],
    [false, "select ';' from users;"],
    [false, "select 'hello' from users;"],
    [true, "Select language from Settings\nSELECT email FROM users;"],
    [false, "Select language from Settings"],
    [false, "Select Workspace from the menu;"],
    [false, "Select language from Settings;"],
    [false, "Select Workspace from menu;"],
    [false, "Select language (English) from Settings;"],
    [false, "Select language: English from Settings;"],
    [false, "Select `language` from Settings;"],
    [false, "Let admins invite members by email"],
    [false, "Return to the previous page"],
    [false, "Class schedule: shows upcoming sessions"],
    [false, "Functionality (beta) is hidden"],
    [false, "Show `<button>Save</button>` on screen"],
    [false, "Select Workspace (default) from the menu;"],
    [false, "Select language (English, French) from Settings;"],
    [false, "Select a workspace from the list"],
    [false, "select language from Settings;"],
    [false, "Select language FROM Settings;"],
    [false, "Select language\n(English) from Settings;"],
    [false, "Select Workspace\n(default) from the menu;"],
    [false, "Select language from Settings; Select Workspace (default) from the menu;"],
    [false, "Select language (English)\n\nfrom Settings;"],

    [true, 'INSERT INTO users ("email") VALUES (1);'],
    [true, "INSERT INTO users (`email`) VALUES (1);"],
    [true, "INSERT INTO users ([email]) VALUES (1);"],
    [true, "INSERT INTO users (email) SELECT 1;"],
    [true, 'insert into users ("email")\nvalues (1);'],
    [true, "insert into users;"],
    [true, "insert\ninto `users`\nselect 1;"],
    [false, 'select "email"\nfrom "users";'],
    [false, "sElEcT [email] fRoM [users];"],
    [false, "select `email` from `users`;"],
    [true, "update `users`\nset `email` = 1\nwhere `email` = 2;"],
    [true, 'DELETE FROM "users"\nWHERE "email" = 1;'],
    [true, "create table [users] ([email] text);"],
    [true, 'alter table "users"\nadd "email" text;'],
    [true, "DrOp TaBlE `users`;"],
    [true, "with [contacts] as (\nselect [email] from [users]\n)\nselect [email] from [contacts];"],
    [false, "Insert a new row into the table (optional);"],
    [false, "Update the profile, then delete the draft from the list;"],
    [false, "Update the profile (optional);"],
    [false, "Delete the draft (after saving) from the list;"],
    [false, "Create a table view from the menu;"],
    [false, "Create a table view (optional) from the menu;"],
    [false, "Drop the file into the upload area;"],
    [false, "Drop the file (CSV) into the upload area;"],
    [false, "With admin access (owner), open Settings;"],
    [false, "Select a language from Settings;"],
    [false, "Select the workspace from the menu;"],
    [false, "Click `Save` from the toolbar;"],
    [false, "Select Count (items) from the menu;"],
    [false, "Return to Settings (default);"],
    [false, "Let users open Settings (default);"],
    [false, "select email from users;"],
    [false, "Select email from users;"],
    [true, "SELECT ABS(balance) FROM accounts;"],
    [true, "SELECT ABS(balance)\n```text\nremoved\n```\nFROM accounts;"],
    [false, "SELECT ABS(balance)\n\nFROM accounts;"],
    [true, "SELECT LENGTH(email) FROM users;"],
    [true, "SELECT (email) FROM users;"],
    [true, "SELECT -1 FROM users;"],
    [true, "SELECT email || 'x' FROM users;"],
    [true, "Notes\nSELECT ABS(balance)\nFROM accounts;"],
    [true, "select abs(balance)\nfrom accounts;"],
    [true, "SeLeCt LENGTH(email) FrOm users;"],
    [true, "create index users_email on users (email);"],
    [true, "create view contacts as select email from users;"],
    [true, "drop index users_email;"],
    [true, "drop view contacts;"],
    [true, "truncate table users;"],
    [true, "select email, name from users;"],
    [true, "select email from users union select name from users;"],
    [true, "select email from users where active;"],
    [true, "select email from users having active;"],
    [true, "select email from users limit all;"],
    [true, "select (email) from users where email <> name;"],
    [true, "select email != name from users;"],
    [true, "select email <= name from users;"],
    [true, "select email >= name from users;"],
    [true, "select email = name from users;"],
    [true, "select -1 from users;"],
    [true, "select length(email) from users"],
    [true, "INSERT INTO users"],
    [true, "UPDATE users SET email"],
    [true, "CREATE TABLE users"],

    [true, "SELECT 1 FROM users;"],
    [true, "select 1 from users;"],
    [false, "select email address from users;"],
    [true, "SELECT email FROM users u;"],
    [true, "select email + 1 from users;"],
    [false, "select 'example' from users;"],
    [true, "SELECT * FROM users;"],
    [true, "SELECT email FROM users;"],
    [true, "SELECT email AS address FROM users;"],
    [true, "import { secret } from './private';"],
    [true, "class Internal {}"],
    [true, "class Internal(Base):"],
    [true, "function internal(value) {"],
    [true, "const value: string = secret;"],
    [true, "let value = 1;"],
    [true, "interface Private { value: string }"],
    [true, "def internal():"],
    [true, '<button onclick="internal()">Save</button>'],
    [true, "SELECT COUNT(*) FROM users;"],
    [true, "SELECT DISTINCT email FROM users;"],
    [true, "SELECT id AS x FROM t;"],
    [true, "select count(*) from users;"],
    [true, "SeLeCt DiStInCt email FrOm users;"],
    [true, "select email from users where active = 1;"],
    [true, "select email from users join teams on users.id = teams.id;"],
    [true, "select email from users group by email;"],
    [true, "select email from users order by email;"],
    [true, "INSERT INTO users (email) VALUES (1);"],
    [true, "CREATE TABLE users (email TEXT);"],
    [true, "SELECT COUNT(*)\nFROM users;"],
    [true, "SELECT\nDISTINCT email\nFROM users;"],
    [true, "SELECT email\nFROM users\nWHERE active = 1;"],
    [true, "INSERT INTO users\n(email) VALUES (1);"],
    [true, "const implementation = 1;"],
    [true, "diff --git a/x b/x\n@@ -1 +1 @@"],
    [true, "    return privateData();"],
    [true, "<script>secret()</script>"],
    [true, "CREATE TABLE users\n(email TEXT);"],
    [true, "create\ntable users\n(email text);"],
    [true, "insert\ninto users\n(email, name)\nvalues\n(1, 2);"],
    [true, "select\ncount(\n*\n)\nfrom users;"],
    [true, "select email\nas address\nfrom users;"],
    [true, "select u.* from users u;"],
    [true, "Select count(email) from users;"],
    [true, "select distinct email from users;"],
    [true, "select email as address from users;"],
    [true, "select email from users having count(*) > 1;"],
    [true, "select email from users limit 1;"],
    [true, "Select language (English) from Settings;\nSELECT COUNT(*)\nFROM users;"],
    [true, "SELECT email\r\nFROM users;"],
    [true, "SELECT email FROM users; SELECT name FROM users;"],
    [true, "select sum(email)\nfrom users;"],
    [true, "select avg(email)\nfrom users;"],
    [true, "select min(email)\nfrom users;"],
    [true, "select max(email)\nfrom users;"],
    [true, "select lower(email)\nfrom users;"],
    [true, "select upper(email)\nfrom users;"],
    [true, "select coalesce(email)\nfrom users;"],
  ])("SQL=%s: %s", async (sql, text) => {
    const value = { ...issue };
    if (location === "title") value.title = text;
    if (location === "body") value.body = `## AC\n- ${text}\n- Session persists`;
    const candidate =
      location === "planner" ? { journeys: [{ ...plan.journeys[0], goal: text }] } : plan;
    const fake = runtime(sql ? [candidate, candidate, candidate] : [candidate, generated]);
    const run = async () =>
      generateDraft(buildDraftInput(value, location === "qa.md" ? `- ${text}` : "Overview"), {
        runtime: fake.adapter,
        credentials,
        model: "test",
        validate: () => flowSchema.parse(flow),
      });
    if (sql) {
      await expect(run()).rejects.toThrow(
        location === "planner"
          ? /planner validation failed.*source code/
          : new RegExp(
              `${location === "qa.md" ? "qa.md" : `issue ${location}`} line \\d+: Black-box`
            )
      );
      expect(fake.starts.map((options) => options.actor)).toEqual(
        location === "planner" ? Array(3).fill("draft-planner") : []
      );
      expect(fake.inputs.join()).not.toContain(text);
      expect(fake.inputs.join()).not.toContain(JSON.stringify(text).slice(1, -1));
    } else {
      expect((await run()).plannerAttempts).toBe(1);
      expect(fake.starts.map((options) => options.actor)).toEqual([
        "draft-planner",
        "draft-generator",
      ]);
      expect(fake.inputs.at(-1)).toContain(JSON.stringify(text).slice(1, -1));
    }
  });
});
it("preserves nested list markers and trims comment remnants without splitting parent coverage", () => {
  const value = buildDraftInput(
    {
      ...issue,
      body: "## AC\n- Account settings <!-- template -->  \n  - Change language\n    1. Persist after refresh\n  - Change time zone\n- Visible <!--template-->",
    },
    "Overview <!--template-->  "
  );
  expect(value.acceptanceCriteria).toEqual([
    {
      id: "AC1",
      text: "Account settings\n  - Change language\n    1. Persist after refresh\n  - Change time zone",
    },
    { id: "AC2", text: "Visible" },
  ]);
  expect(value.issue.body).not.toMatch(/[ \t]+\n|[ \t]+$/);
  expect(value.qaMarkdown).toBe("Overview");
});
it("normalizes tab indentation before preserving nested AC boundaries", () => {
  const value = buildDraftInput(
    {
      ...issue,
      body: "## AC\n\t- Account settings\n\t\t- Change language\n\t\t  Keep it after refresh",
    },
    "Overview"
  );
  expect(value.acceptanceCriteria).toEqual([
    { id: "AC1", text: "Account settings\n    - Change language\n      Keep it after refresh" },
  ]);
});

describe("quoted SQL statement boundaries", () => {
  it.each([
    "select `hello from world` from users;",
    "select [hello from world] from users;",
    "select 'hello''; from world' from users;",
    'select "hello""; from world" from users;',
    "select `hello``; from world` from users;",
    "select [hello]]; from world] from users;",
    "select 'hello;\nfrom world' from users;",
    "select email from 'hello from world';",
    "select email from [hello; from world];",
  ])("limitation: allows quote-only SELECT syntax: %s", (text) => {
    expect(() => assertBlackBox(text)).not.toThrow();
  });
  it.each([
    "update [from; users] set email = 'value';",
    "with `from; users` as (select email from users)",
    "select 'a from b', count(*) from users;",
    "select (select count(email)) from users;",
  ])("rejects SQL markers outside quoted contents: %s", (text) => {
    expect(() => assertBlackBox(text)).toThrow("input line 1: Black-box");
  });
  it.each([
    "Click 'SELECT email FROM users;' to see the example",
    "Click 'the user's SELECT email FROM users' label;",
    'Click "SELECT email FROM users;" to see the example',
    "Click `SELECT email FROM users;` to see the example",
    "Click [SELECT email FROM users;] to see the example",
  ])("does not treat quoted words as SQL keywords: %s", (text) => {
    expect(() => assertBlackBox(text)).not.toThrow();
  });
});

describe("SQL statement locations and cleaning", () => {
  it.each(["title", "body", "qa.md"])(
    "retains %s source lines after removing fences and comments",
    (location) => {
      const text = [
        "Overview",
        "```sql",
        "SELECT ignored FROM hidden;",
        "```",
        "<!-- template",
        "comment -->",
        "Instructions",
        "SELECT COUNT(*)",
        "FROM users;",
      ].join("\n");
      const value = { ...issue };
      if (location === "title") value.title = text;
      if (location === "body") value.body = text;
      expect(() => buildDraftInput(value, location === "qa.md" ? text : "Overview")).toThrow(
        `${location === "qa.md" ? "qa.md" : `issue ${location}`} line 8: Black-box input contains possible source code; remove it before drafting`
      );
    }
  );
  it.each([
    ["Notes\nSelect language (English) from Settings;\nSELECT COUNT(*)\nFROM users;", 12],
    ["Notes; SELECT COUNT(*)\nFROM users;", 10],
    ["Notes\nINSERT INTO users\n(email) VALUES (1);", 11],
    ["Notes\nSELECT ABS(balance)\nFROM accounts;", 11],
    ["Notes; select abs(balance)\nfrom accounts;", 10],
    ["Select language from Settings\nSELECT email FROM users;", 11],
    ["Select language from Settings\nselect 'hello; from world', count(*) from users;", 11],
    ["Click 'Save; then continue'\nSELECT email FROM users;", 11],
    ["Click 'Save; then continue';\nSELECT email FROM users;", 11],
    ["Click 'Save;\nthen continue'\nSELECT email FROM users;", 12],
    ["Don't execute this query:\nSELECT email FROM users;\nDon't persist it.", 11],
    ["The user's example:\nSELECT email FROM users;\nThe owner's note.", 11],
    ["Don't use the old menu.\nSELECT email || 'x' FROM users;", 11],
    ["Don't use the old menu.\nSELECT 'x' FROM users;", 11],
    ["Don't use the old menu.\nSELECT email FROM users WHERE name = 'a';", 11],
    ["Don't use the old menu.\nselect count(*) from users where name = 'a';", 11],
    ["Don't use the old menu.\nINSERT INTO users (email) VALUES ('a');", 11],
    ["Don't use the old menu.\nDELETE FROM users WHERE name = 'a';", 11],
    ["It's done.\nSELECT email || 'x' FROM users;", 11],
    ["It's done.\nSELECT 'x' FROM users;", 11],
    ["It's done.\nSELECT email FROM users WHERE name = 'a';", 11],
    ["It's done.\nselect count(*) from users where name = 'a';", 11],
    ["It's done.\nINSERT INTO users (email) VALUES ('a');", 11],
    ["It's done.\nDELETE FROM users WHERE name = 'a';", 11],
    ["Users can't edit.\nSELECT email || 'x' FROM users;", 11],
    ["Users can't edit.\nSELECT 'x' FROM users;", 11],
    ["Users can't edit.\nSELECT email FROM users WHERE name = 'a';", 11],
    ["Users can't edit.\nselect count(*) from users where name = 'a';", 11],
    ["Users can't edit.\nINSERT INTO users (email) VALUES ('a');", 11],
    ["Users can't edit.\nDELETE FROM users WHERE name = 'a';", 11],
    ["Don't use the old menu.\nSELECT email FROM users;", 11],
    ["Notes\nCREATE TABLE users\n(email TEXT);", 11],
    ["Notes\r\nSELECT\r\nDISTINCT email\r\nFROM users;", 11],
  ] as const)("locates the statement start: %s", (text, line) => {
    expect(() => assertBlackBox(text, "planner goal", 10)).toThrow(
      `planner goal line ${line}: Black-box input contains possible source code; remove it before drafting`
    );
  });
  it.each(["\n\n", "\n  \n", ";\n"])("does not join separate statements across %j", (separator) => {
    expect(() => assertBlackBox(`SELECT email${separator}FROM users;`)).not.toThrow();
  });
  it("removes fenced and commented SQL before statement validation", () => {
    const value = buildDraftInput(
      {
        ...issue,
        body:
          issue.body +
          "\n```sql\nSELECT COUNT(*)\nFROM users;\n```\n<!-- SELECT email\nFROM users; -->",
      },
      "Overview"
    );
    expect(value.issue.body).not.toContain("SELECT");
    expect(value.removedBlocks).toBe(1);
  });
  it("checks SQL after removing inline comments", () => {
    expect(() =>
      buildDraftInput(issue, "Notes\nSELECT <!-- annotation --> COUNT(*)\nFROM users;")
    ).toThrow("qa.md line 2: Black-box");
  });
});

it.each(["title", "body", "qa.md"])(
  "checks the cleaned %s statement across a removed fence",
  (location) => {
    const text = "Notes\nSELECT COUNT(*)\n```text\nremoved\n```\nFROM users;";
    const value = { ...issue };
    if (location === "title") value.title = text;
    if (location === "body") value.body = text;
    expect(() => buildDraftInput(value, location === "qa.md" ? text : "Overview")).toThrow(
      `${location === "qa.md" ? "qa.md" : `issue ${location}`} line 2: Black-box`
    );
  }
);

// Contract rule 4: bare or quoted SELECTs without uppercase keywords or other syntax are limitations.
// These axes vary independently, including table and column quoting.
const sqlQuoting = {
  bare: (name: string) => name,
  double: (name: string) => `"${name}"`,
  backtick: (name: string) => "`" + name + "`",
  bracket: (name: string) => `[${name}]`,
};
const sqlCasing = {
  upper: (text: string) => text.toUpperCase(),
  lower: (text: string) => text.toLowerCase(),
  mixed: (text: string) =>
    text.replace(/[a-z]/gi, (char, index: number) =>
      index % 2 ? char.toUpperCase() : char.toLowerCase()
    ),
};
for (const [quoting, quote] of Object.entries(sqlQuoting)) {
  const table = quote("users"),
    column = quote("email"),
    alias = quote("address"),
    cte = quote("contacts");
  const families = {
    select: [`SELECT ${column}`, `FROM ${table}`],
    count: [`SELECT COUNT(${column})`, `FROM ${table}`],
    countStar: ["SELECT COUNT(*)", `FROM ${table}`],
    distinct: [`SELECT DISTINCT ${column}`, `FROM ${table}`],
    alias: [`SELECT ${column} AS ${alias}`, `FROM ${table}`],
    insertValues: [`INSERT INTO ${table} (${column})`, "VALUES (1)"],
    insertSelect: [`INSERT INTO ${table} (${column})`, `SELECT ${column}`, `FROM ${table}`],
    update: [`UPDATE ${table}`, `SET ${column} = 1`, `WHERE ${column} = 2`],
    delete: [`DELETE FROM ${table}`, `WHERE ${column} = 1`],
    create: [`CREATE TABLE ${table}`, `(${column} TEXT)`],
    alter: [`ALTER TABLE ${table}`, `ADD ${column} TEXT`],
    drop: ["DROP TABLE", table],
    with: [
      `WITH ${cte} AS (`,
      `SELECT ${column}`,
      `FROM ${table}`,
      ")",
      `SELECT ${column}`,
      `FROM ${cte}`,
    ],
  };
  for (const [casing, changeCase] of Object.entries(sqlCasing)) {
    for (const [layout, separator] of [
      ["single", " "],
      ["multiline", "\n"],
    ] as const) {
      describe(`SQL combinations: ${quoting}/${casing}/${layout}`, () => {
        it.each(Object.entries(families))("classifies %s", (family, clauses) => {
          const text = changeCase(clauses.join(separator) + ";");
          const limitation = family === "select" && casing !== "upper";
          if (limitation) expect(() => assertBlackBox(text, "fixture", 7)).not.toThrow();
          else
            expect(() => assertBlackBox(text, "fixture", 7)).toThrow("fixture line 7: Black-box");
        });
      });
    }
  }
}
describe.each(Object.entries(sqlCasing))("natural language: %s", (_name, changeCase) => {
  it.each([
    "Select language (English) from Settings;",
    "Insert a new row into the table (optional);",
    "Update the profile, then delete the draft from the list;",
    "Update the profile (optional);",
    "Delete the draft (after saving) from the list;",
    "Create a table view from the menu;",
    "Create a table view (optional) from the menu;",
    "Drop the file into the upload area;",
    "Drop the file (CSV) into the upload area;",
    "With admin access (owner), open Settings;",
  ])("classifies %s", (text) => {
    // Rule 2a also applies to prose written with both SQL keywords uppercase.
    if (_name === "upper" && text.startsWith("Select "))
      expect(() => assertBlackBox(changeCase(text))).toThrow("Black-box");
    else expect(() => assertBlackBox(changeCase(text))).not.toThrow();
  });
});

// Rule 4 is intentional: the quality guardrail cannot distinguish these from UI prose.
it.each([
  "select email from users;",
  "Select email from users;",
  "sElEcT [email] fRoM [users];",
  'select "email"\nfrom "users";',
  'select "hello from world" from users;',
  "select ';' from users;",
  "select 'example' from users;",
  "select 'hello from world' from users;",
  "select 'hello' from users;",
  "select `email` from `users`;",
])("limitation: allows %s", (text) => {
  expect(() => assertBlackBox(text)).not.toThrow();
});

// Remaining review probes exercise cleaning/layout; representative cases above cover all four entries.
it.each([
  [false, "Check Count (items) in the menu;"],
  [false, "Select workspace from the menu (default);"],
  [false, "```sql\nSELECT ABS(balance) FROM accounts;\n```"],
  [true, "Notes\nSELECT COUNT(*)\nFROM users;"],
  [true, "SELECT <!-- annotation --> COUNT(*)\nFROM users;"],
  [true, "SELECT COUNT(*)\n```text\nremoved\n```\nFROM users;"],
  [true, "SELECT email\nFROM users\nWHERE active=1;"],
  [true, "SeLeCt COUNT(*)\nFrOm users;"],
  [true, "select email\nfrom users\nwhere active = 1;"],
])("cleaned review probe SQL=%s: %s", (sql, text) => {
  const build = () => buildDraftInput({ ...issue, body: `${issue.body}\n\n${text}` }, "Overview");
  if (sql) expect(build).toThrow(/issue body line \d+: Black-box/);
  else {
    const input = build();
    if (text.startsWith("```")) expect(input.issue.body).not.toContain("SELECT");
    else expect(input.issue.body).toContain(text);
  }
});
