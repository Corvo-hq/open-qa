import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { normalizeActions, SecretRedactor } from "@corvo/qa-engine";
import { controlSchemas } from "@corvo/qa-engine/protocol";
import { expect, it } from "vitest";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { TEST_TOKENS, TestStageClient } from "./test-stage-client";

it("fires two isolated browser buttons within 100ms through MCP arm and HTTP fire", async () => {
  const clicks = new Map<string, number>();
  const fixture = createServer((req, res) => {
    const url = new URL(req.url!, "http://fixture");
    if (url.pathname === "/clicked")
      clicks.set(url.searchParams.get("actor")!, Number(url.searchParams.get("at")));
    res.setHeader("content-type", "text/html");
    res.end(
      `<button onclick="fetch('/clicked?actor=${url.pathname.slice(1)}&at='+(performance.timeOrigin+performance.now()))">Send</button>`
    );
  });
  const dir = await mkdtemp(join(tmpdir(), "qa-together-"));
  let stage: RunningStage | undefined;
  const clients: Client[] = [];
  try {
    await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
    stage = await startStageServer(
      stageConfigSchema.parse({
        ...TEST_TOKENS,
        port: 0,
        dir,
        page: {
          target: "dev",
          allowedOrigins: [origin],
          timeoutMs: 5000,
          permissions: {
            alice: ["arm", "web_click", "view_snapshot"],
            bob: ["arm", "web_click", "view_snapshot"],
          },
        },
      })
    );
    const control = new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
    const tool = async (client: Client, name: string, args: JsonObject) => {
      const result = await client.callTool({ name, arguments: args });
      const content = result.content as Array<{ type: string; text?: string }>;
      return JSON.parse(content.find((item) => item.type === "text")!.text!) as {
        ok: boolean;
        data: JsonObject;
      };
    };
    for (const actor of ["alice", "bob"] as const) {
      await control.openView({ actor, view: actor, type: "page", url: `${origin}/${actor}` });
      await control.setStep({ actor, step: `send/${actor}`, barrier: "send", level: "semantic" });
      const client = new Client({ name: actor, version: "0" });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${stage.url}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens[actor]}` } },
        })
      );
      const snapshot = await tool(client, "view_snapshot", { view: actor });
      const ref = String(snapshot.data.text).match(/\[ref=([^\]]+)\].*Send|Send.*\[ref=([^\]]+)\]/);
      expect(ref).not.toBeNull();
      expect(
        await tool(client, "arm", {
          tool: "web_click",
          args: { view: actor, ref: ref![1] ?? ref![2] },
        })
      ).toMatchObject({ ok: true });
      expect(clicks.size).toBe(0);
    }
    const denied = await fetch(`${stage.url}/fire`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ barrier: "send", actors: ["alice", "bob"] }),
    });
    expect(denied.status).toBe(403);
    const result = await control.fire({ barrier: "send", actors: ["alice", "bob"] });
    expect(result.actions).toMatchObject([
      { actor: "alice", ok: true, startedAt: expect.any(Number) },
      { actor: "bob", ok: true, startedAt: expect.any(Number) },
    ]);
    expect(result.maxSkewMs).toBeLessThanOrEqual(100);
    await expect.poll(() => clicks.size).toBe(2);
    const actualSkew = Math.abs(clicks.get("alice")! - clicks.get("bob")!);
    expect(actualSkew).toBeLessThanOrEqual(100);
    expect(stage.log.after(0).filter((event) => event.kind === "together_fired")).toMatchObject([
      { ...result },
    ]);
    await expect(control.fire({ barrier: "send", actors: ["alice", "bob"] })).rejects.toThrow(
      /409/
    );
    const cached = normalizeActions(stage.log.after(0), new SecretRedactor());
    // Normalize each actor independently, excluding observations and conductor fire echoes.
    expect(cached).toHaveLength(2);
    for (const actor of ["alice", "bob"] as const) {
      await control.setStep({ actor, step: `warm/${actor}`, barrier: "warm", level: "semantic" });
      const command = cached!.find((command) => command.args.view === actor)!;
      expect(command.arm).toBe(true);
      const response = await fetch(`${stage.url}/replay`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TEST_TOKENS.conductorToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          actor,
          step: `warm/${actor}`,
          commands: [command],
          postconditions: [{ type: "web.visible", text: "Send" }],
        }),
      });
      expect(response.status).toBe(200);
      expect(controlSchemas.replay.response.parse(await response.json())).toEqual({ ok: true });
    }
    const warm = await control.fire({ barrier: "warm", actors: ["alice", "bob"] });
    expect(warm.actions.every((action) => action.ok)).toBe(true);
    expect(
      stage.log
        .after(0)
        .filter(
          (event) => event.kind === "action" && event.by === "replay" && event.tool === "web_click"
        )
    ).toHaveLength(2);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await stage?.close();
    await new Promise<void>((resolve) => {
      fixture.close(() => resolve());
      fixture.closeAllConnections();
    });
    await rm(dir, { recursive: true, force: true });
  }
}, 15000);
