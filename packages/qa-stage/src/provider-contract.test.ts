import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compile, parseFlow, ProviderRegistry, type ProviderModule } from "@corvo/qa-engine";
import type {
  CloseViewRequest,
  OpenViewRequest,
  OpenViewResponse,
} from "@corvo/qa-engine/protocol";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { stageConfigSchema } from "./config";
import type { StageProvider } from "./providers";
import { startStageServer } from "./server";
import type { ToolCommand } from "./surface-adapter";
import { TestStageClient, TEST_TOKENS } from "./test-stage-client";

function consumer(id: string, version: string, target: string) {
  const surface = `${id}-screen`;
  const tool = `${id}-store`;
  const access = `${id}-auth`;
  const notice = `${id}-notices`;
  const lookup = `${id}_lookup`;
  const open = new Map<string, OpenViewResponse>();
  const lookupTool: ToolCommand = {
    name: lookup,
    scope: "actor",
    description: `Read ${id} data`,
    inputSchema: z.strictObject({}),
    execute: async () => ({ data: { consumer: id } }),
  };
  const module: ProviderModule<StageProvider> = {
    apiVersion: 1,
    id,
    version,
    surfaces: [{ id: surface, placements: ["local-host"], targets: [target] }],
    tools: [{ id: tool, placements: ["local-host"], targets: [target], commands: [lookup] }],
    accessPolicies: [
      {
        id: access,
        targets: [target],
        credentialKeys: ["DEMO_TOKEN"],
        headers: ({ DEMO_TOKEN }) => ({ authorization: `Bearer ${DEMO_TOKEN}` }),
      },
    ],
    notifications: [{ id: notice, deliver: vi.fn() }],
    stage: vi.fn(() => [
      {
        name: surface,
        tools: [],
        views: {
          list: () => [...open.values()],
          observe: vi.fn(),
          snapshot: vi.fn(),
          screenshot: vi.fn(),
          text: vi.fn(),
        },
        openView: async ({ view, actor, url }: Extract<OpenViewRequest, { type: "provider" }>) => {
          const result = { view, actor, url, type: "rendered" as const };
          open.set(view, result);
          return result;
        },
        closeView: async ({ view }: CloseViewRequest) => {
          open.delete(view);
          return { view, closed: true as const };
        },
      },
      { name: tool, tools: [lookupTool] },
    ]),
  };
  return { module, target, surface, tool, access, notice, lookup, open };
}

const catalog = consumer("catalog", "1.4.0", "catalog-test");
const ledger = consumer("ledger", "2.1.0", "ledger-test");

it("reserves none for snapshots without an access policy", () => {
  const registry = new ProviderRegistry();
  expect(() =>
    registry.register({
      apiVersion: 1,
      id: "demo-access",
      version: "1.0.0",
      accessPolicies: [{ ...catalog.module.accessPolicies![0], id: "none" }],
    })
  ).toThrow("Reserved access policy ID: none");
});

it.each([catalog, ledger])(
  "routes $surface and $tool using only serialized references",
  async (fixture) => {
    const { module, target, surface, tool, access, notice, lookup, open } = fixture;
    const registry = new ProviderRegistry<StageProvider>()
      .register(catalog.module)
      .register(ledger.module);
    const input = {
      key: "demo",
      name: "Demo",
      story: "Read a fixture",
      actors: { alice: { views: ["main"], tools: [tool] } },
      views: { main: { surface } },
      steps: [{ do: "Read" }],
    };
    expect(() =>
      parseFlow({ ...input, views: { main: { surface, isolation: "context" } } }, {}, {}, registry)
    ).toThrow("Browser isolation requires a stage-managed view");
    const plan = compile(parseFlow(input, {}, {}, registry), undefined, {
      providers: registry,
      target: { name: target, access, placement: "local-host" },
    });
    const refs = JSON.parse(JSON.stringify(plan.providers));
    const expected = { provider: module.id, version: module.version };
    expect(refs).toEqual([
      { kind: "surface", id: surface, ...expected },
      { kind: "tool", id: tool, ...expected },
      { kind: "access", id: access, ...expected },
    ]);
    expect(registry.notification(notice).id).toBe(notice);
    expect(() => registry.register(module)).toThrow(`Duplicate provider: ${module.id}`);
    expect(() =>
      registry.register({
        apiVersion: 1,
        id: "spoof-pr",
        version: "1.0.0",
        notifications: [{ id: "pr", deliver: vi.fn() }],
      })
    ).toThrow("reserved notification provider: pr");
    expect(() =>
      parseFlow({ ...input, views: { main: { surface: "uninstalled" } } }, {}, {}, registry)
    ).toThrow("unknown surface uninstalled");
    expect(() =>
      compile(
        parseFlow(input, {}, {}, registry),
        { file: "fixture.flow.yaml", position: () => ({ line: 9, col: 4 }) },
        {
          providers: registry,
          target: { name: "elsewhere", placement: "local-host" },
        }
      )
    ).toThrow(`surface ${surface} is unavailable on target elsewhere`);

    const dir = await mkdtemp(join(tmpdir(), "qa-provider-"));
    const origin = "https://fixture.example";
    const config = stageConfigSchema.parse({
      ...TEST_TOKENS,
      port: 0,
      dir,
      providers: refs,
      page: {
        target: "staging",
        targetOrigin: origin,
        allowedOrigins: [origin],
        permissions: { alice: [lookup], bob: [] },
        accessHeaders: { origin, headers: { authorization: "Bearer synthetic" } },
      },
    });
    const clients: Client[] = [];
    let stage: Awaited<ReturnType<typeof startStageServer>> | undefined;
    try {
      await expect(
        startStageServer(config, { providers: new ProviderRegistry<StageProvider>() })
      ).rejects.toThrow(`Missing compatible provider ${module.id}@${module.version}`);
      stage = await startStageServer(config, { providers: registry });
      expect(module.stage).toHaveBeenCalledWith(refs.slice(0, 2));
      const control = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
      const view = {
        actor: "alice",
        view: "main",
        type: "provider",
        surface,
        url: `${origin}/demo`,
      };
      await expect(control.openView({ ...view, url: "https://outside.example/" })).rejects.toThrow(
        "outside the allowed origins"
      );
      expect(open.size).toBe(0);
      await expect(control.openView(view)).resolves.toMatchObject({
        type: "rendered",
        url: view.url,
      });
      for (const actor of ["alice", "bob"] as const) {
        const client = new Client({ name: actor, version: "0" });
        clients.push(client);
        await client.connect(
          new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
            requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[actor]}` } },
          })
        );
      }
      expect((await clients[0].listTools()).tools.map(({ name }) => name)).toContain(lookup);
      expect((await clients[1].listTools()).tools.map(({ name }) => name)).not.toContain(lookup);
      const result = await clients[0].callTool({ name: lookup, arguments: {} });
      expect(result).toMatchObject({
        isError: false,
        content: [{ type: "text", text: expect.stringContaining(`"consumer":"${module.id}"`) }],
      });
      expect(await clients[1].callTool({ name: lookup, arguments: {} })).toMatchObject({
        isError: true,
      });
      await expect(control.closeView({ view: "main" })).resolves.toEqual({
        view: "main",
        closed: true,
      });
      expect(open.size).toBe(0);
    } finally {
      await Promise.all(clients.map((client) => client.close()));
      await stage?.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
);
