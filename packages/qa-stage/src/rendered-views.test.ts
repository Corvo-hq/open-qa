import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import sharp from "sharp";
import { replayEventSchema, replayIndexSchema } from "@corvo/qa-engine/protocol";
import { offlinePlayer } from "./replay-test-player";
import { inject, afterEach, expect, it } from "vitest";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { stageConfigSchema } from "./config";
import { startStageServer, type RunningStage } from "./server";
import { TestStageClient, TEST_TOKENS } from "./test-stage-client";

let stage: RunningStage | undefined;
let dir: string;
afterEach(async () => {
  await stage?.close();
  if (dir) await rm(dir, { recursive: true, force: true });
});
async function fixture() {
  dir = await mkdtemp(join(tmpdir(), "qa-rendered-"));
  stage = await startStageServer(
    stageConfigSchema.parse({
      dir,
      port: 0,
      ...TEST_TOKENS,
      page: {
        isolation: inject("isolation"),
        target: "dev",
        allowedOrigins: ["http://127.0.0.1:1"],
        timeoutMs: 5000,
        permissions: {
          alice: [
            "view_list",
            "view_snapshot",
            "view_text",
            "view_screenshot",
            "web_click",
            "screen_click",
          ],
        },
      },
    })
  );
  return new TestStageClient(stage.url, TEST_TOKENS.conductorToken);
}
async function push(view: string, content: unknown, token = TEST_TOKENS.conductorToken) {
  return fetch(`${stage!.url}/views/render`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ view, content }),
  });
}
async function actor() {
  const client = new Client({ name: "rendered-test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${stage!.url}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TEST_TOKENS.actorTokens.alice}` } },
    })
  );
  return client;
}
it("renders chat embeds and inert buttons, exposes snapshots, and refuses semantic and pixel actions", async () => {
  const control = await fixture();
  expect(
    await control.openView({
      actor: "alice",
      view: "alice.chat",
      type: "rendered",
      template: "chat",
    })
  ).toMatchObject({ type: "rendered" });
  await control.recordStart({ views: ["alice.chat"] });
  const content = {
    template: "chat" as const,
    title: "Incident channel",
    messages: [
      {
        id: "m1",
        author: "Sample app",
        time: "2026-10-25T12:00:00Z",
        content: "Investigation complete. Latency < 100 ms.",
        embeds: [
          {
            title: "Database recovered",
            description: "Latency is normal",
            fields: [{ name: "Status", value: "Resolved" }],
          },
        ],
        buttons: [{ label: "View incident" }],
      },
    ],
  };
  expect(await control.renderView({ view: "alice.chat", content })).toEqual({
    view: "alice.chat",
    rendered: true,
  });
  let screenshot: Buffer | undefined;
  const client = await actor();
  try {
    const snapshot = await client.callTool({
      name: "view_snapshot",
      arguments: { view: "alice.chat" },
    });
    expect(JSON.stringify(snapshot)).toContain("Database recovered");
    expect(JSON.stringify(snapshot)).toContain("Latency < 100 ms.");
    expect(JSON.stringify(snapshot)).toContain("View incident");
    for (const [name, args] of [
      ["web_click", { ref: "e1" }],
      ["screen_click", { x: 30, y: 30 }],
    ] as const) {
      const result = await client.callTool({ name, arguments: { view: "alice.chat", ...args } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("read_only_view");
    }
    const shot = CallToolResultSchema.parse(
      await client.callTool({
        name: "view_screenshot",
        arguments: { view: "alice.chat" },
      })
    );
    expect(shot.isError).toBe(false);
    const image = shot.content.find((item) => item.type === "image");
    if (image?.type !== "image") throw new Error("Missing screenshot");
    screenshot = Buffer.from(image.data, "base64");
    if (process.env.QA_RENDERED_SCREENSHOT)
      await writeFile(process.env.QA_RENDERED_SCREENSHOT, screenshot);
    expect(shot.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })])
    );
  } finally {
    await client.close();
  }
  await control.recordStop({ views: "all" });
  const index = replayIndexSchema.parse(
    JSON.parse(await readFile(join(dir, "views/alice.chat/index.json"), "utf8"))
  );
  const events = (
    await Promise.all(
      index.blocks.map(async (block) =>
        gunzipSync(await readFile(join(dir, "views/alice.chat", block.path)))
          .toString("utf8")
          .trim()
          .split("\n")
          .map((line) => replayEventSchema.parse(JSON.parse(line)).event)
      )
    )
  ).flat();
  const replay = await offlinePlayer(dir, events);
  try {
    const frame = replay.page.frameLocator("iframe");
    await expect
      .poll(() => frame.getByRole("heading", { name: "Database recovered" }).count())
      .toBe(1);
    expect(await frame.getByRole("button", { name: "View incident" }).isDisabled()).toBe(true);
    await replay.page.locator("iframe").evaluate((element) => (element.style.border = "0"));
    const restored = await replay.page.locator("iframe").screenshot();
    const original = await sharp(screenshot!).removeAlpha().raw().toBuffer();
    const pixels = await sharp(restored).removeAlpha().raw().toBuffer();
    expect(pixels.length).toBe(original.length);
    const meanDifference =
      pixels.reduce((sum, value, i) => sum + Math.abs(value - original[i]!), 0) / pixels.length;
    expect(meanDifference).toBeLessThan(0.5);
    expect(replay.misses).toEqual([]);
  } finally {
    await replay.browser.close();
  }
  expect((await push("alice.chat", content, TEST_TOKENS.actorTokens.alice)).status).toBe(403);
  const shell = await fetch(`${stage!.url}/rendered`);
  expect(shell.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(await shell.text()).not.toContain("Database recovered");
  const injected = {
    ...content,
    messages: [
      { ...content.messages[0]!, content: "<script>document.body.textContent='ATTACK'</script>" },
    ],
  };
  expect((await push("alice.chat", injected)).status).toBe(200);
  const observer = await actor();
  try {
    expect(
      JSON.stringify(
        await observer.callTool({ name: "view_snapshot", arguments: { view: "alice.chat" } })
      )
    ).toContain("<script>");
  } finally {
    await observer.close();
  }
  expect(
    (await push("alice.chat", { template: "email", from: "a", subject: "b", html: "c" })).status
  ).toBe(400);
  await control.closeView({ view: "alice.chat" });
  expect((await push("alice.chat", content)).status).toBe(403);
  await control.openView({
    actor: "alice",
    view: "alice.chat",
    type: "rendered",
    template: "email",
  });
});
it("sanitizes email HTML and preserves its readable structure without fetching remote content", async () => {
  const control = await fixture();
  await control.openView({
    actor: "alice",
    view: "alice.email",
    type: "rendered",
    template: "email",
  });
  expect(
    (
      await push("alice.email", {
        template: "email",
        from: "Sample app <qa@example.test>",
        subject: "Invitation",
        html: '<h1>Welcome</h1><p>Hello <strong>Alice</strong></p><script>document.body.textContent="ATTACK"</script><img src="https://example.test/tracker"><a href="javascript:alert(1)">Read more</a><iframe srcdoc="bad"></iframe><form><input value="bad"></form><svg><script>SECRETSCRIPT()</script><style>.x{}</style><foreignObject><p>FOREIGN_HTML</p></foreignObject></svg><math><mi>MATH_TEXT</mi><annotation-xml encoding="text/html"><p>MATH_HTML</p></annotation-xml></math><p>After foreign content</p>',
      })
    ).status
  ).toBe(200);
  const client = await actor();
  try {
    const result = JSON.stringify(
      await client.callTool({ name: "view_snapshot", arguments: { view: "alice.email" } })
    );
    expect(result).toContain("Invitation");
    expect(result).toContain("Welcome");
    expect(result).toContain("Alice");
    expect(result).not.toContain("ATTACK");
    expect(result).not.toContain("tracker");
    for (const dropped of ["SECRETSCRIPT", ".x{}", "FOREIGN_HTML", "MATH_TEXT", "MATH_HTML"])
      expect(result).not.toContain(dropped);
    expect(result).toContain("After foreign content");
  } finally {
    await client.close();
  }
  expect(
    stage!.log.after(0).filter((e) => e.kind === "network" && e.url.includes("example.test"))
  ).toEqual([]);
});
