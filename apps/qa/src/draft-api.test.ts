import * as files from "node:fs/promises";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parse, stringify } from "yaml";
import type { AgentRuntime } from "@corvo/qa-engine";
import { draftIssue, readGithubIssue } from "./draft-api";
import { checkFlows } from "./flow-check";
import { loadFlowDocuments } from "./flow-loader";
vi.mock("node:fs/promises", async (original) => ({
  ...(await original<typeof import("node:fs/promises")>()),
}));
const roots: string[] = [];
async function registeredAuth(path: string) {
  await mkdir(join(path, "hooks"), { recursive: true });
  await writeFile(
    join(path, "hooks/registry.json"),
    JSON.stringify({
      module: "./fixture.ts",
      exportName: "createRegistry",
      hooks: ["auth.sign-in"],
    })
  );
  await writeFile(
    join(path, "hooks/fixture.ts"),
    'throw new Error("Validation must not execute registry code");'
  );
}
async function root() {
  const path = await mkdtemp(join(tmpdir(), "draft-test-"));
  roots.push(path);
  await writeFile(join(path, "qa.md"), "# Product\nVisitors can sign in.");
  return path;
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const path of roots.splice(0)) await rm(path, { recursive: true, force: true });
});
const issue = {
  number: 42,
  title: "Sign in",
  body: "## Acceptance criteria\n- Visitor sees Welcome\n```diff\n+const source = secret;\n```",
};
const flow = {
  key: "ignored",
  name: "Sign in",
  story: "A visitor wants to sign in to see their workspace.",
  actors: { visitor: { views: ["page"] } },
  views: { page: { surface: "web", owner: "visitor", start: "/" } },
  steps: [
    {
      id: "login",
      actor: "visitor",
      do: "Sign in to the workspace",
      expect: [{ "web.visible": { text: "Welcome" } }],
    },
  ],
};
function dependencies(invalid = false, generatedFlow = flow, plannerGoal = "Sign in") {
  const inputs: string[] = [];
  const runtime: AgentRuntime = {
    id: "fake",
    async start(options) {
      return {
        async close() {},
        async *turn(text) {
          inputs.push(text);
          yield {
            kind: "text",
            text: JSON.stringify(
              options.actor === "draft-planner"
                ? {
                    journeys: [
                      { actor: "Visitor", goal: plannerGoal, success: "Welcome", ac: ["AC1"] },
                    ],
                  }
                : {
                    yaml: invalid ? "no: flow" : stringify(generatedFlow),
                    coverage: [
                      { ac: "AC1", checks: [{ step: "login", kind: "expect", index: 0 }] },
                    ],
                  }
            ),
          };
          yield { kind: "turn_end", reason: "done" };
        },
      };
    },
  };
  return {
    inputs,
    runtime,
    credentials: {
      resolve: async () => ({ mode: "env" as const, env: { OPENAI_API_KEY: "fixture-team-key" } }),
    },
    readIssue: vi.fn(async () => issue),
  };
}
describe.each(["title", "body", "qa.md", "planner"])(
  "SQL publication boundary in %s",
  (location) => {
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
      [
        true,
        "with [contacts] as (\nselect [email] from [users]\n)\nselect [email] from [contacts];",
      ],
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
      const path = await root();
      const deps = dependencies(false, flow, location === "planner" ? text : undefined);
      const starts = vi.spyOn(deps.runtime, "start");
      deps.readIssue.mockResolvedValue({
        ...issue,
        ...(location === "title" ? { title: text } : {}),
        ...(location === "body" ? { body: `## AC\n- ${text}` } : {}),
      });
      if (location === "qa.md") await writeFile(join(path, "qa.md"), text);
      const result = draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
      if (sql) {
        await expect(result).rejects.toThrow(/source code/);
        expect(starts.mock.calls.map(([options]) => options.actor)).toEqual(
          location === "planner" ? Array(3).fill("draft-planner") : []
        );
        expect(deps.inputs.join()).not.toContain(text);
        expect(deps.inputs.join()).not.toContain(JSON.stringify(text).slice(1, -1));
        expect(await readdir(path)).toEqual(["qa.md"]);
      } else {
        const published = await result;
        expect(deps.inputs.at(-1)).toContain(JSON.stringify(text).slice(1, -1));
        expect(await readFile(join(path, published.bundle), "utf8")).toContain(
          JSON.stringify(text).slice(1, -1)
        );
        expect(await loadFlowDocuments(path, path)).toHaveLength(1);
      }
    });
  }
);
it("reads only issue JSON with an argument vector and checks the returned identity", async () => {
  const run = vi.fn(async () => JSON.stringify(issue));
  expect(await readGithubIssue(42, "example/product", undefined, run)).toEqual(issue);
  expect(run).toHaveBeenCalledWith(
    ["issue", "view", "42", "--json", "number,title,body", "--repo", "example/product"],
    undefined
  );
  await expect(readGithubIssue(43, undefined, undefined, run)).rejects.toThrow(/identity/);
});
it("publishes validated draft plus sanitized input, plan and AC table; never overwrites", async () => {
  const path = await root();
  const deps = dependencies();
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  expect(result.status).toBe("draft");
  expect(result.source).toBe("drafts/issue-42.flow.yaml");
  expect(
    await checkFlows(join(path, result.source), { root: path, lint: true, strict: true })
  ).toMatchObject({ failed: false });
  const audit = await readFile(join(path, result.bundle), "utf8");
  expect(audit).toContain('"removedBlocks": 1');
  expect(audit).toContain('"journeys"');
  expect(audit).not.toContain("const source");
  expect(deps.inputs.join()).not.toContain("const source");
  expect(await readFile(join(path, result.review), "utf8")).toContain("AC1");
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /exist/i
  );
});
it("leaves no flow or partial bundle when generation fails three validations", async () => {
  const path = await root();
  await expect(
    draftIssue({ root: path, issue: 42, model: "fixture" }, dependencies(true))
  ).rejects.toThrow(/3 attempts/);
  expect(await readdir(path)).toEqual(["qa.md"]);
});
it("rejects traversal and symlinked input without reading GitHub", async () => {
  const path = await root();
  const deps = dependencies();
  await expect(
    draftIssue({ root: path, suite: "../outside", issue: 42, model: "fixture" }, deps)
  ).rejects.toThrow(/suite/);
  await rm(join(path, "qa.md"));
  await symlink(join(path, "elsewhere"), join(path, "qa.md"));
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /symbolic/
  );
  expect(deps.readIssue).not.toHaveBeenCalled();
});
it("rejects an issue key in another suite before the model and leaves the catalog loadable", async () => {
  const path = await root();
  await mkdir(join(path, "a"));
  await mkdir(join(path, "b"));
  await draftIssue({ root: path, suite: "a", issue: 42, model: "fixture" }, dependencies());
  const deps = dependencies();
  await expect(
    draftIssue({ root: path, suite: "b", issue: 42, model: "fixture" }, deps)
  ).rejects.toThrow(/Flow key issue-42 already exists/);
  expect(deps.inputs).toEqual([]);
  expect(await readdir(join(path, "b"))).toEqual([]);
  expect(await loadFlowDocuments(path, join(path, "a"))).toHaveLength(1);
});
it.each(["yaml", "ts"])(
  "rejects an existing active %s identity anywhere in the root",
  async (extension) => {
    const path = await root();
    const active = { ...flow, key: "issue-42", status: "active" };
    await writeFile(
      join(path, `active.flow.${extension}`),
      extension === "yaml"
        ? stringify(active)
        : `import { defineFlow } from "@corvo/qa-engine"; export default defineFlow(${JSON.stringify(active)});`
    );
    await mkdir(join(path, "suite"));
    const deps = dependencies();
    await expect(
      draftIssue({ root: path, suite: "suite", issue: 42, model: "fixture" }, deps)
    ).rejects.toThrow(/Flow key issue-42 already exists/);
    expect(deps.inputs).toEqual([]);
    expect(await readdir(join(path, "suite"))).toEqual([]);
    expect((await loadFlowDocuments(path))[0]?.flow.status).toBe("active");
  }
);
it.each(["draft.json", "review.md", "flow.yaml"])(
  "rejects existing %s before calling the model with a friendly diagnostic",
  async (extension) => {
    const path = await root();
    await mkdir(join(path, "drafts"));
    const name = `issue-42.${extension}`;
    await writeFile(
      join(path, "drafts", name),
      extension === "flow.yaml" ? stringify({ ...flow, key: "other" }) : "existing"
    );
    const deps = dependencies();
    await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
      /^Draft artifacts already exist/
    );
    expect(deps.inputs).toEqual([]);
    expect(await readdir(join(path, "drafts"))).toEqual([name]);
  }
);
it("inherits registered suite hooks without exposing them to the model", async () => {
  const path = await root();
  await registeredAuth(path);
  const setup = [{ hook: "auth.sign-in", params: { actor: "visitor" } }];
  await writeFile(join(path, "_suite.yaml"), stringify({ setup }));
  const deps = dependencies();
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  expect(result.flow.setup).toEqual(setup);
  expect(deps.inputs.join()).not.toContain("auth.sign-in");
  expect((await loadFlowDocuments(path))[0]?.flow.setup).toEqual(setup);
});
it("rejects unregistered suite hooks before starting the model", async () => {
  const path = await root();
  await writeFile(join(path, "_suite.yaml"), stringify({ setup: [{ hook: "missing.hook" }] }));
  const deps = dependencies();
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /hook.*registered/i
  );
  expect(deps.inputs).toEqual([]);
  expect(await readdir(path)).toEqual(["_suite.yaml", "qa.md"]);
});
it.each(["setup", "teardown", "run", "modelSettings"])(
  "rejects model-authored %s even if it names a registered hook",
  async (field) => {
    const path = await root();
    const deps = dependencies(false, {
      ...flow,
      [field]:
        field === "modelSettings"
          ? { provider: "openai" }
          : field === "run"
            ? "arbitrary"
            : [{ hook: "auth.sign-in" }],
    });
    await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
      /model.*hook|model.*run/i
    );
    expect(await readdir(path)).toEqual(["qa.md"]);
  }
);
it("serializes concurrent cross-suite publications without leaving loser artifacts", async () => {
  const path = await root();
  await mkdir(join(path, "a"));
  await mkdir(join(path, "b"));
  const results = await Promise.allSettled(
    ["a", "b"].map((suite) =>
      draftIssue({ root: path, suite, issue: 42, model: "fixture" }, dependencies())
    )
  );
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const loser = results.findIndex((result) => result.status === "rejected");
  expect(await readdir(join(path, loser === 0 ? "a" : "b"))).toEqual([]);
  expect(await loadFlowDocuments(path)).toHaveLength(1);
});
it("checks identity again if an active flow appears while generation is running", async () => {
  const path = await root();
  const deps = dependencies();
  const readIssue = async () => {
    await writeFile(join(path, "active.flow.yaml"), stringify({ ...flow, key: "issue-42" }));
    return issue;
  };
  await expect(
    draftIssue({ root: path, issue: 42, model: "fixture" }, { ...deps, readIssue })
  ).rejects.toThrow(/Flow key issue-42 already exists/);
  expect(await readdir(path)).toEqual(["active.flow.yaml", "qa.md"]);
  expect(await loadFlowDocuments(path)).toHaveLength(1);
});
it("keeps registered file hooks as metadata without executing their module", async () => {
  const path = await root();
  await mkdir(join(path, "hooks"));
  await writeFile(
    join(path, "hooks", "fixture.ts"),
    'throw new Error("SOURCE_MUST_NOT_RUN"); export async function prepare() {}'
  );
  const setup = [{ hook: "fixture.prepare" }];
  await writeFile(join(path, "_suite.yaml"), stringify({ setup }));
  const deps = dependencies();
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  expect(result.flow.setup).toEqual(setup);
  expect(deps.inputs.join()).not.toMatch(/SOURCE_MUST_NOT_RUN|fixture.prepare/);
  expect(JSON.parse(await readFile(join(path, result.bundle), "utf8")).usage).toEqual(result.usage);
});
it("requires an existing hook export before generation", async () => {
  const path = await root();
  await mkdir(join(path, "hooks"));
  await writeFile(join(path, "hooks", "fixture.ts"), "export async function other() {}");
  await writeFile(join(path, "_suite.yaml"), stringify({ setup: [{ hook: "fixture.prepare" }] }));
  const deps = dependencies();
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /hook.*registered/i
  );
  expect(deps.inputs).toEqual([]);
});
it("does not allow config-only hooks to bypass suite approval", async () => {
  const path = await root();
  await writeFile(
    join(path, "config.yaml"),
    stringify({ defaults: { setup: [{ hook: "auth.sign-in" }] } })
  );
  const deps = dependencies();
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /declared in the suite/
  );
  expect(deps.inputs).toEqual([]);
});
it.each([0, -1, NaN, 1.5, 2_147_483_648])(
  "rejects invalid timeout %s before generation",
  async (timeoutMs) => {
    const path = await root();
    const deps = dependencies();
    await expect(
      draftIssue({ root: path, issue: 42, model: "fixture", timeoutMs }, deps)
    ).rejects.toThrow(/timeout/);
    expect(deps.inputs).toEqual([]);
  }
);

it("publishes model fields without freezing inherited suite/config defaults", async () => {
  const path = await root();
  await registeredAuth(path);
  const setup = [{ hook: "auth.sign-in", params: { actor: "visitor" } }];
  await writeFile(
    join(path, "_suite.yaml"),
    stringify({ setup, tier: "T1", tags: ["smoke"], record: [] })
  );
  await writeFile(join(path, "config.yaml"), stringify({ defaults: { budget: { actions: 17 } } }));
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, dependencies());
  expect(result.flow).toMatchObject({
    setup,
    tier: "T1",
    tags: ["smoke"],
    record: [],
    budget: { actions: 17 },
  });
  expect(parse(await readFile(join(path, result.source), "utf8"))).toEqual({
    ...flow,
    key: "issue-42",
    status: "draft",
    prod: "never",
  });
  await writeFile(
    join(path, "_suite.yaml"),
    stringify({ setup: [], tier: "T2", tags: ["updated"] })
  );
  await writeFile(join(path, "config.yaml"), stringify({ defaults: { budget: { actions: 23 } } }));
  expect((await loadFlowDocuments(path))[0]?.flow).toMatchObject({
    setup: [],
    tier: "T2",
    tags: ["updated"],
    budget: { actions: 23 },
  });
});
it("reports a missing suite in readable English before generation", async () => {
  const path = await root();
  const deps = dependencies();
  await expect(
    draftIssue({ root: path, suite: "missing", issue: 42, model: "fixture" }, deps)
  ).rejects.toThrow(/^Suite directory does not exist; choose an existing suite/);
  expect(deps.inputs).toEqual([]);
});
it("summarizes invalid suite fields without printing Zod JSON", async () => {
  const path = await root();
  await writeFile(join(path, "_suite.yaml"), "tier: wrong");
  const deps = dependencies();
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /^Invalid draft data: tier:/
  );
  expect(deps.inputs).toEqual([]);
});
it("escapes links, images and HTML from requirement text in the review outline", async () => {
  const path = await root();
  const text =
    "Show ![image](https://example.test/image) and [link](https://example.test) <button>";
  const deps = dependencies();
  deps.readIssue.mockResolvedValue({ ...issue, title: text, body: `## AC\n- ${text}` });
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  const review = await readFile(join(path, result.review), "utf8");
  expect(review).not.toContain("![image](");
  expect(review).not.toContain("[link](");
  expect(review).not.toContain("<button>");
  expect(review).toContain("image");
});

it("gives publication a fresh short deadline after generation finishes", async () => {
  const path = await root();
  const generation = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(generation.signal);
  const deps = dependencies();
  const start = deps.runtime.start.bind(deps.runtime);
  deps.runtime.start = async (...args) => {
    const session = await start(...args);
    return {
      ...session,
      async close() {
        await session.close();
        if (args[0].actor === "draft-generator")
          generation.abort(new Error("Generation deadline elapsed"));
      },
    };
  };
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  expect(timeout).toHaveBeenLastCalledWith(30_000);
  expect(await readFile(join(path, result.source), "utf8")).toContain("issue-42");
});
it("attempts all rollback unlinks and preserves the publication error when cleanup also fails", async () => {
  const path = await root();
  const original = files.link;
  const unlink = files.unlink;
  vi.spyOn(files, "link").mockImplementation(async (source, target) => {
    if (String(target).endsWith(".flow.yaml")) throw new Error("original publication failure");
    await original(source, target);
  });
  const cleanup = vi.spyOn(files, "unlink").mockImplementation(async (file) => {
    if (String(file).endsWith(".review.md")) throw new Error("cleanup failure");
    await unlink(file);
  });
  await expect(
    draftIssue({ root: path, issue: 42, model: "fixture" }, dependencies())
  ).rejects.toThrow("original publication failure");
  expect(cleanup).toHaveBeenCalledWith(join(path, "drafts/issue-42.draft.json"));
  expect(await readdir(join(path, "drafts"))).toEqual(["issue-42.review.md"]);
});

it("honors caller cancellation during publication and removes all owned artifacts", async () => {
  const path = await root();
  const controller = new AbortController();
  const link = files.link;
  vi.spyOn(files, "link").mockImplementation(async (source, target) => {
    await link(source, target);
    controller.abort(new Error("caller canceled publication"));
  });
  await expect(
    draftIssue(
      { root: path, issue: 42, model: "fixture", signal: controller.signal },
      dependencies()
    )
  ).rejects.toThrow("caller canceled publication");
  expect(await readdir(join(path, "drafts"))).toEqual([]);
});

it("preserves the cancellation reason when a file write wraps it in AbortError", async () => {
  const path = await root();
  const controller = new AbortController();
  const reason = new Error("Draft canceled by SIGINT");
  const aborted = Object.assign(new Error("The operation was aborted", { cause: reason }), {
    name: "AbortError",
    code: "ABORT_ERR",
  });
  const open = files.open;
  let writes = 0;
  vi.spyOn(files, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[1] === "wx" && ++writes === 2)
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        controller.abort(reason);
        throw aborted;
      });
    return handle;
  });
  await expect(
    draftIssue(
      { root: path, issue: 42, model: "fixture", signal: controller.signal },
      dependencies()
    )
  ).rejects.toMatchObject({ message: reason.message, cause: aborted });
  expect(writes).toBe(2);
  expect(await readdir(join(path, "drafts"))).toEqual([]);
});

it.each([{ tier: "T1", setup: [{ hook: "missing.hook" }] }, { setup: [{ hook: "missing.hook" }] }])(
  "rejects drafts/_suite.yaml before models, preventing reload overrides: %j",
  async (nested) => {
    const path = await root();
    await registeredAuth(path);
    await mkdir(join(path, "suite/drafts"), { recursive: true });
    await writeFile(
      join(path, "suite/_suite.yaml"),
      stringify({ tier: "T2", setup: [{ hook: "auth.sign-in" }] })
    );
    await writeFile(join(path, "suite/drafts/_suite.yaml"), stringify(nested));
    const deps = dependencies();
    await expect(
      draftIssue({ root: path, suite: "suite", issue: 42, model: "fixture" }, deps)
    ).rejects.toThrow(/drafts\/_suite.yaml.*parent suite/);
    expect(deps.inputs).toEqual([]);
    expect(deps.readIssue).not.toHaveBeenCalled();
    expect(await readdir(join(path, "suite/drafts"))).toEqual(["_suite.yaml"]);
  }
);
it("rechecks drafts defaults under the publication lock", async () => {
  const path = await root();
  const deps = dependencies();
  deps.readIssue.mockImplementation(async () => {
    await mkdir(join(path, "drafts"));
    await writeFile(join(path, "drafts/_suite.yaml"), "tier: T1\n");
    return issue;
  });
  await expect(draftIssue({ root: path, issue: 42, model: "fixture" }, deps)).rejects.toThrow(
    /drafts\/_suite.yaml/
  );
  expect(await readdir(join(path, "drafts"))).toEqual(["_suite.yaml"]);
});
it.each([
  { suite: { tier: "T1" }, config: {}, required: true },
  { suite: { tier: "T1", budget: { usd: 1 } }, config: {}, required: true },
  { suite: { tier: "T1", budget: { minutes: 2 } }, config: {}, required: false },
  { suite: { tier: "T1" }, config: { budgets: { T1: { actions: 30 } } }, required: false },
  { suite: {}, config: { defaults: { tier: "T1" } }, required: true },
  { suite: { tier: "T2" }, config: { defaults: { tier: "T1" } }, required: false },
])(
  "supplies safe budget requirements on the first generator attempt: %j",
  async ({ suite, config, required }) => {
    const path = await root();
    await registeredAuth(path);
    await writeFile(
      join(path, "_suite.yaml"),
      stringify({
        ...suite,
        setup: [{ hook: "auth.sign-in", params: { actor: "visitor", privateValue: "host-only" } }],
      })
    );
    await writeFile(join(path, "config.yaml"), stringify(config));
    const deps = dependencies(false, { ...flow, ...(required ? { budget: { actions: 30 } } : {}) });
    const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
    expect(result.attempts).toBe(1);
    const requirements = JSON.parse(deps.inputs[1]!).requirements;
    expect(requirements).toMatchObject({
      requiresBudget: required,
      budget: {
        yamlExample: "budget: { actions: 30, minutes: 5 }",
        actions: "integer > 0",
        minutes: "number > 0",
      },
    });
    expect(deps.inputs.join()).not.toMatch(/auth.sign-in|privateValue|host-only/);
    expect(
      await checkFlows(join(path, result.source), { root: path, lint: true, strict: true })
    ).toMatchObject({ failed: false });
  }
);
it("retains nested AC line boundaries in the bundle and escaped review table", async () => {
  const path = await root();
  const deps = dependencies();
  deps.readIssue.mockResolvedValue({
    ...issue,
    body: "## AC\n- Account settings <!-- template -->\n  - Change language\n  - Show <button>",
  });
  const result = await draftIssue({ root: path, issue: 42, model: "fixture" }, deps);
  expect(
    JSON.parse(await readFile(join(path, result.bundle), "utf8")).input.acceptanceCriteria
  ).toEqual([{ id: "AC1", text: "Account settings\n  - Change language\n  - Show <button>" }]);
  expect(await readFile(join(path, result.review), "utf8")).toContain(
    "Account settings<br>  - Change language<br>  - Show &lt;button>"
  );
});
