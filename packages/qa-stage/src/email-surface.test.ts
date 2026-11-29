import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { compile, parseFlow, runFlow } from "@corvo/qa-engine";
import { FakeExecutor, FakeHooks, MemoryRunStore, ScriptedSession } from "@corvo/qa-engine/testing";
import {
  controlSchemas,
  emailToolNames,
  pageToolNames,
  replayIndexSchema,
  replayEventSchema,
  type ToolResult,
  type JsonObject,
} from "@corvo/qa-engine/protocol";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { TestStageClient, TEST_TOKENS } from "./test-stage-client";
import { offlinePlayer } from "./replay-test-player";

let stage: RunningStage | undefined;
let website: Server | undefined;
let dir: string;
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await stage?.close();
  website?.closeAllConnections();
  await new Promise<void>((resolve) => (website ? website.close(() => resolve()) : resolve()));
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function fixture(allowAliceEmail = false) {
  dir = await mkdtemp(join(tmpdir(), "qa-email-"));
  let recipient = "member+current@example.test";
  let invited = false;
  let joined = false;
  website = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    if (url.pathname === "/invite") {
      invited = true;
      response.end("<h1>Invitation sent</h1>");
    } else if (url.pathname === "/join" && url.searchParams.get("token") === "fake-invite-secret") {
      joined = true;
      response.end(
        "<h1>Joined successfully</h1><p>Invitation sent to Ben. Sample app members in 2026 use localhost:3000.</p>"
      );
    } else response.end('<h1>Invite a member</h1><a href="/invite">Send invitation</a>');
  });
  await new Promise<void>((resolve) => website!.listen(0, "127.0.0.1", resolve));
  const address = website.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture address");
  const origin = `http://127.0.0.1:${address.port}`;
  const transport = vi.fn<typeof fetch>(async (input) => {
    const url = String(input);
    if (url.includes("oauth2")) return Response.json({ access_token: "fake-access" });
    if (url.includes("/messages?"))
      return Response.json({
        messages: invited ? [{ id: "old" }, { id: "other" }, { id: "current" }] : [],
      });
    const id = url.split("/messages/")[1]!.split("?")[0];
    return Response.json({
      internalDate: id === "old" ? "1" : String(Date.now()),
      payload: {
        headers: [
          { name: "To", value: id === "other" ? "member+other-run@example.test" : recipient },
          { name: "From", value: "Sample app <sender@example.test>" },
          { name: "Subject", value: "Workspace invitation 654321" },
        ],
        mimeType: "text/html",
        body: {
          data: Buffer.from(
            `<p>Join the workspace. Code 654321</p><a href="${origin}/join?token=fake-invite-secret&lang=en&ref=1">Accept invitation</a><a href="https://denied.example/v?token=outside-secret">Outside</a><a href="${origin}/join?token=duplicate-secret">Duplicate</a><a href="${origin}/join?token=another-secret">Duplicate</a>`
          ).toString("base64url"),
        },
      },
    });
  });
  stage = await startStageServer(
    stageConfigSchema.parse({
      dir,
      port: 0,
      ...TEST_TOKENS,
      email: {
        clientId: "fake-client-id",
        clientSecret: "fake-client-secret",
        refreshToken: "fake-refresh",
      },
      page: {
        target: "dev",
        allowedOrigins: [origin],
        permissions: {
          alice: [...pageToolNames, ...(allowAliceEmail ? emailToolNames : [])],
          bob: [...pageToolNames, ...emailToolNames],
        },
      },
    }),
    { emailFetch: transport }
  );
  const control = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
  async function actor(name: "alice" | "bob") {
    const client = new Client({ name: "email-test", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${stage!.url}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[name]}` } },
      })
    );
    clients.push(client);
    return client;
  }
  return {
    control,
    origin,
    transport,
    actor,
    invite: () => {
      invited = true;
    },
    joined: () => joined,
    recipient: (address: string) => {
      recipient = address;
    },
  };
}
const privateValues = [
  "654321",
  "fake-invite-secret",
  "outside-secret",
  "duplicate-secret",
  "another-secret",
  "fake-client-secret",
  "fake-refresh",
  "fake-access",
];
function privateFree(value: unknown) {
  for (const secret of privateValues)
    expect(typeof value === "string" ? value : JSON.stringify(value)).not.toContain(secret);
}
it("reads only its leased address, rejects cross-actor/link-policy access, and records masked email", async () => {
  const { control, origin, actor, invite } = await fixture();
  await control.openView({
    actor: "bob",
    view: "mail",
    type: "rendered",
    template: "email",
    email: { address: "member+current@example.test" },
  });
  await control.openView({ actor: "bob", view: "web", type: "page", url: origin });
  await control.openView({ actor: "alice", view: "admin", type: "page", url: origin });
  await control.recordStart({ views: ["mail", "web"] });
  invite();
  const bob = await actor("bob");
  const read = await bob.callTool({ name: "email_read", arguments: { view: "mail" } });
  expect(read.isError).toBe(false);
  expect(JSON.stringify(read)).toContain("•••");
  expect(JSON.stringify(read)).not.toContain('"other"');
  expect(JSON.stringify(read)).not.toContain('"old"');
  privateFree(read);
  if (process.env.QA_EMAIL_EVIDENCE) {
    const screenshot = await bob.callTool({ name: "view_screenshot", arguments: { view: "mail" } });
    const image = (screenshot.content as { type: string; data?: string }[]).find(
      (part) => part.type === "image"
    );
    expect(image?.data).toBeTruthy();
    await mkdir(process.env.QA_EMAIL_EVIDENCE, { recursive: true });
    await writeFile(
      join(process.env.QA_EMAIL_EVIDENCE, "email.png"),
      Buffer.from(image!.data!, "base64")
    );
  }
  privateFree(await bob.callTool({ name: "view_snapshot", arguments: { view: "mail" } }));
  expect(
    (
      await control.expect({
        actor: "bob",
        view: "mail",
        condition: {
          type: "email.received",
          to: "MEMBER+current@Example.test",
          subject_contains: "Workspace invitation",
          contains: "Join the workspace",
          within: "2s",
        },
      })
    ).passed
  ).toBe(true);
  expect(
    (
      await control.expect({
        actor: "bob",
        view: "mail",
        condition: { type: "email.received", to: "other@example.test" },
      })
    ).evidence.invalid
  ).toBe(true);
  expect(
    (
      await bob.callTool({
        name: "email_read",
        arguments: { view: "mail", to: "other@example.test" },
      })
    ).isError
  ).toBe(true);
  for (const text of ["Outside", "Duplicate", "Missing"])
    expect(
      (
        await bob.callTool({
          name: "email_open_link",
          arguments: { view: "web", sourceView: "mail", message: "current", text },
        })
      ).isError
    ).toBe(true);
  expect(
    (
      await bob.callTool({
        name: "email_open_link",
        arguments: {
          view: "admin",
          sourceView: "mail",
          message: "current",
          text: "Accept invitation",
        },
      })
    ).isError
  ).toBe(true);
  const alice = await actor("alice");
  expect((await alice.listTools()).tools.map((tool) => tool.name)).not.toContain("email_read");
  expect((await alice.callTool({ name: "email_read", arguments: { view: "mail" } })).isError).toBe(
    true
  );
  const opened = await bob.callTool({
    name: "email_open_link",
    arguments: { view: "web", sourceView: "mail", message: "current", text: "Accept invitation" },
  });
  expect(opened.isError).toBe(false);
  privateFree(opened);
  expect(
    (
      await control.expect({
        actor: "bob",
        view: "web",
        condition: { type: "web.visible", text: "Joined successfully" },
      })
    ).passed
  ).toBe(true);
  const ordinary = "Invitation sent to Ben. Sample app members in 2026 use localhost:3000.";
  expect(
    JSON.stringify(await bob.callTool({ name: "view_text", arguments: { view: "web" } }))
  ).toContain(ordinary);
  expect(
    (
      await control.expect({
        actor: "bob",
        view: "web",
        condition: { type: "web.visible", text: ordinary },
      })
    ).passed
  ).toBe(true);
  await control.recordStop({ views: "all" });
  const index = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/mail/index.json"), "utf8"))
  );
  const events = (
    await Promise.all(
      index.blocks.map(async (block) =>
        gunzipSync(await readFile(join(dir, "views/mail", block.path)))
          .toString("utf8")
          .trim()
          .split("\n")
          .map((line) => replayEventSchema.parse(JSON.parse(line)).event)
      )
    )
  ).flat();
  privateFree(events);
  const replay = await offlinePlayer(dir, events);
  try {
    const frame = replay.page.frameLocator("iframe");
    await expect
      .poll(() => frame.getByText("Join the workspace.", { exact: false }).count())
      .toBeGreaterThan(0);
    const dom = await frame.locator("body").innerText();
    privateFree(dom);
    expect(dom).toContain("•••");
    expect(replay.misses).toEqual([]);
  } finally {
    await replay.browser.close();
  }
  const webIndex = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/web/index.json"), "utf8"))
  );
  const webEvents = (
    await Promise.all(
      webIndex.blocks.map(async (block) =>
        gunzipSync(await readFile(join(dir, "views/web", block.path)))
          .toString("utf8")
          .trim()
          .split("\n")
          .map((line) => replayEventSchema.parse(JSON.parse(line)).event)
      )
    )
  ).flat();
  privateFree(webEvents);
  expect(JSON.stringify(webEvents)).toContain(ordinary);
  const webReplay = await offlinePlayer(dir, webEvents);
  try {
    await expect
      .poll(() => webReplay.page.frameLocator("iframe").locator("body").innerText())
      .toContain(ordinary);
    expect(webReplay.misses).toEqual([]);
  } finally {
    await webReplay.browser.close();
  }
  const log = await readFile(join(dir, "events.ndjson"), "utf8");
  privateFree(log);
  expect(log).toContain(ordinary);
}, 30000);

it("runs admin invite → member email → joined through a compiled multi-actor flow", async () => {
  const f = await fixture();
  const admin = await f.actor("alice");
  const member = await f.actor("bob");
  const store = new MemoryRunStore();
  const artifacts = await mkdtemp(join(tmpdir(), "qa-email-flow-artifacts-"));
  const handler =
    (client: Client) =>
    async (call: { tool: string; args: JsonObject }): Promise<ToolResult> => {
      const result = await client.callTool({ name: call.tool, arguments: call.args });
      expect(result.isError, JSON.stringify(result)).toBe(false);
      privateFree(result);
      const content = result.content as { type: string; text?: string }[];
      return JSON.parse(content.find((part) => part.type === "text")!.text!);
    };
  const plan = compile(
    parseFlow({
      key: "email-invite",
      name: "Invitation",
      story: "Admin invites member",
      record: ["rrweb"],
      actors: { alice: { views: ["web"] }, bob: { views: ["mail", "web"], lease: "email-inbox" } },
      views: { web: { surface: "web", start: "/" }, mail: { surface: "email" } },
      steps: [
        {
          id: "invite",
          actor: "alice",
          do: "Invite the leased member",
          expect: [{ "web.visible": { text: "Invitation sent" } }],
        },
        {
          actor: "bob",
          after: ["invite"],
          do: "Read email",
          expect: [
            {
              "email.received": {
                to: "{{lease.email.inbox}}",
                subject_contains: "Workspace invitation",
                contains: "Join the workspace",
                within: "2s",
              },
            },
          ],
        },
        {
          actor: "bob",
          do: "Open Accept invitation",
          expect: [{ "web.visible": { text: "Joined successfully" } }],
        },
      ],
    })
  );
  try {
    const openView = f.control.openView;
    const opened = vi.spyOn(f.control, "openView").mockImplementation(async (request, signal) => {
      const parsed = controlSchemas.openView.request.parse(request);
      if (parsed.type === "rendered" && parsed.email) f.recipient(parsed.email.address);
      return openView(request, signal);
    });
    const result = await runFlow(plan, {
      executor: new FakeExecutor(),
      placement: "local-host",
      connectStage: () => f.control,
      leases: {
        acquire: async (spec) => ({
          id: "fake-lease",
          runId: spec.runId,
          actor: spec.actor,
          resources: {},
          allocations: [
            {
              actor: "bob",
              kind: "email-inbox",
              resource: "inbox",
              value: { address: "member@example.test" },
            },
          ],
        }),
        release: async () => {},
      },
      runtime: {
        id: "scripted",
        start: async (options) =>
          options.actor === "alice"
            ? new ScriptedSession(
                [
                  [
                    {
                      kind: "tool_call",
                      id: "invite",
                      tool: "web_goto",
                      args: { view: "alice.web", url: `${f.origin}/invite` },
                    },
                    { kind: "turn_end", reason: "done" },
                  ],
                ],
                handler(admin)
              )
            : new ScriptedSession(
                [
                  [
                    { kind: "tool_call", id: "read", tool: "email_read", args: { view: "mail" } },
                    { kind: "turn_end", reason: "done" },
                  ],
                  [
                    {
                      kind: "tool_call",
                      id: "open",
                      tool: "email_open_link",
                      args: {
                        view: "bob.web",
                        sourceView: "mail",
                        message: "current",
                        text: "Accept invitation",
                      },
                    },
                    { kind: "turn_end", reason: "done" },
                  ],
                ],
                handler(member)
              ),
      },
      hooks: new FakeHooks(),
      store,
      clock: { now: () => performance.now() },
      ids: { next: (prefix) => `${prefix}-email-fixture` },
      target: { url: f.origin },
      brief: { qaMd: "Use supplied tools" },
      artifacts: () => ({ type: "directory", path: artifacts }),
      eventGraceMs: 100,
    });
    expect(result.verdict, store.getRun(result.runId)?.result?.reason).toBe("passed");
    expect(f.joined()).toBe(true);
    const email = opened.mock.calls
      .map(([request]) => controlSchemas.openView.request.parse(request))
      .find((request) => request.type === "rendered" && request.email);
    expect(email).toMatchObject({
      email: { address: expect.stringMatching(/^member\+qa-[a-f0-9]+-[a-f0-9]+@example.test$/) },
    });
    privateFree(store.getRun(result.runId));
    privateFree(await readFile(join(dir, "events.ndjson"), "utf8"));
    if (process.env.QA_EMAIL_EVIDENCE) {
      await mkdir(process.env.QA_EMAIL_EVIDENCE, { recursive: true });
      await cp(artifacts, join(process.env.QA_EMAIL_EVIDENCE, "stage"), { recursive: true });
      await writeFile(
        join(process.env.QA_EMAIL_EVIDENCE, "events.ndjson"),
        store
          .getRun(result.runId)!
          .events.map((event) => JSON.stringify(event))
          .join("\n") + "\n"
      );
    }
  } finally {
    await rm(artifacts, { recursive: true, force: true });
  }
}, 30000);

it("rejects shared inbox bindings even when actor addresses differ only by case", async () => {
  const { control } = await fixture(true);
  await control.openView({
    actor: "bob",
    view: "mail",
    type: "rendered",
    template: "email",
    email: { address: "member+current@example.test" },
  });
  await expect(
    control.openView({
      actor: "alice",
      view: "other-mail",
      type: "rendered",
      template: "email",
      email: { address: "MEMBER+current@Example.test" },
    })
  ).rejects.toThrow("email_shared");
});
