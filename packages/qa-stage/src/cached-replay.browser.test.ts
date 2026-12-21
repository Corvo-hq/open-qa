import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { normalizeActions, SecretRedactor } from "@corvo/qa-engine";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import type { JsonObject, ReplayCommand, ReplayRequest, RunEvent } from "@corvo/qa-engine/protocol";
import { PageViews } from "./page-views";
import { pageConfigSchema } from "./page-policy";
import { ToolGateway } from "./tool-gateway";

const fixture = createServer((_req, res) => res.end("<body></body>"));
let pages: PageViews, dir: string, gateway: ToolGateway, log: FakeStage;
let events: RunEvent[];
const emit: FakeStage["append"] = (event) => {
  const saved = log.append(event);
  events.push(saved);
  return saved;
};
const signal = () => new AbortController().signal;
const check = vi.fn(async () => ({ passed: true, evidence: {} }));
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
  dir = await mkdtemp(join(tmpdir(), "cached-replay-"));
  pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: [origin], timeoutMs: 15000 }),
    dir,
    ["alice"]
  );
  log = new FakeStage();
  events = [];
  await pages.open(
    { actor: "alice", view: "web", type: "page", url: origin },
    { emit: emit, signal: signal() }
  );
  gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [pages.surface],
    secrets: { password: "fake-replay-password" },
    permissions: {
      alice: [
        "web_click",
        "web_fill",
        "web_wait_for",
        "screen_click",
        "screen_type",
        "screen_drag",
        "arm",
      ],
    },
  });
  gateway.setStep({ actor: "alice", step: "send", level: "hybrid" });
  check.mockClear();
});
afterEach(async () => {
  await pages?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { recursive: true, force: true });
});
const page = () => pages.entry("web").page;
async function record(tool: string, args: JsonObject): Promise<ReplayCommand> {
  expect(
    await gateway.call(
      { actor: "alice", emit: (event) => emit({ ...event, actor: "alice", by: "agent" }) },
      tool,
      { view: "web", ...args }
    )
  ).toMatchObject({ ok: true });
  const actions = events.filter((event) => event.kind === "action");
  const commands = normalizeActions(actions.slice(-1), new SecretRedactor());
  expect(commands).toHaveLength(1);
  return commands![0]!;
}
async function ref(name: string) {
  return (await pages.snapshot("web", { actor: "alice" }))
    .split("\n")
    .find((line) => line.includes(`"${name}"`))!
    .match(/ref=([^\]]+)/)![1]!;
}
async function replay(commands: ReplayCommand[], load = true) {
  const request: ReplayRequest = {
    actor: "alice",
    step: "send",
    postconditions: [{ type: "web.visible", text: "Ready" }],
    commands: await Promise.all(
      commands.map(async (command) => ({
        ...command,
        ...(load && command.target?.layer === "pixel" && command.target.end
          ? {
              endCropImage: (await readFile(join(dir, command.target.end.crop))).toString("base64"),
            }
          : {}),
        ...(load && command.target?.crop
          ? { cropImage: (await readFile(join(dir, command.target.crop))).toString("base64") }
          : {}),
      }))
    ),
  };
  return gateway.replay(request, { emit: emit, signal: signal() }, check);
}
it("finds a moved button semantically and never clicks the old coordinate", async () => {
  await page().setContent('<button onclick="window.hits=(window.hits||0)+1">Send</button>');
  const command = await record("web_click", { ref: await ref("Send") });
  await page().setContent(
    '<button onclick="window.wrong=true">Decoy</button><button style="position:absolute;left:400px" onclick="window.hits++">Send</button>'
  );
  expect(await replay([command])).toEqual({ ok: true });
  expect(await page().evaluate("[window.hits, Boolean(window.wrong)]")).toEqual([2, false]);
  expect(events.some((event) => event.kind === "action" && event.by === "replay")).toBe(true);
  expect(check).toHaveBeenCalledOnce();
});
it.each(["renamed", "duplicate"])(
  "rejects a %s button without a click",
  async (change) => {
    await page().setContent('<button onclick="window.hits=(window.hits||0)+1">Send</button>');
    const command = await record("web_click", { ref: await ref("Send") });
    await page().setContent(
      change === "renamed"
        ? '<button onclick="window.hits++">Changed</button>'
        : '<button onclick="window.hits++">Send</button><button onclick="window.hits++">Send</button>'
    );
    expect(await replay([command])).toMatchObject({ ok: false, commandIndex: 0 });
    expect(await page().evaluate("window.hits")).toBe(1);
    expect(check).not.toHaveBeenCalled();
  },
  10000
);
it("uses an unchanged canvas crop when semantic identity disappears", async () => {
  await page().setContent(
    '<canvas role="button" aria-label="Send" width="200" height="100" onclick="window.hits=(window.hits||0)+1"></canvas>'
  );
  const command = await record("web_click", { ref: await ref("Send") });
  await page()
    .locator("canvas")
    .evaluate((node) => {
      node.removeAttribute("role");
      node.removeAttribute("aria-label");
    });
  expect(await replay([command])).toEqual({ ok: true });
  expect(await page().evaluate("window.hits")).toBe(2);
  expect(events.at(-1)).toMatchObject({ by: "replay", target: { layer: "pixel" } });
}, 10000);
it("declines pixel replay when a privacy mask conceals the target", async () => {
  await page().setContent(
    '<button data-open-qa-redact style="width:180px;height:80px" onclick="window.hits=(window.hits||0)+1">Private action</button>'
  );
  const command = await record("screen_click", { x: 60, y: 40 });
  await page()
    .locator("button")
    .evaluate((node) => {
      node.textContent = "Another action";
    });
  expect(await replay([command])).toMatchObject({ ok: false });
  expect(await page().evaluate("window.hits")).toBe(1);
}, 10000);
it("compares pixel crops and refuses changed, missing and inconsistent evidence", async () => {
  await page().setContent(
    '<canvas width="200" height="100" onclick="window.hits=(window.hits||0)+1"></canvas>'
  );
  const command = await record("screen_click", { x: 60, y: 40 });
  expect(await replay([command])).toEqual({ ok: true });
  expect(await replay([command], false)).toMatchObject({ ok: false });
  expect(await replay([{ ...command, args: { ...command.args, x: 70 } }])).toMatchObject({
    ok: false,
  });
  await page()
    .locator("canvas")
    .evaluate((node) => {
      (node as HTMLCanvasElement).getContext("2d")!.fillRect(0, 0, 200, 100);
    });
  expect(await replay([command])).toMatchObject({ ok: false });
  expect(await page().evaluate("window.hits")).toBe(2);
}, 10000);
it("validates every command before allowing secret injection or any earlier effect", async () => {
  await page().setContent(
    '<button onclick="window.wrong=true">Send</button><input aria-label="Password">'
  );
  const command: ReplayCommand = {
    tool: "web_click",
    args: { view: "web" },
    target: { layer: "semantic", role: "button", name: "Send" },
  };
  for (const bad of [
    { tool: "web_fill", args: { view: "{{secrets.password}}", value: "x" } },
    { tool: "web_fill", args: { view: "web", value: "fake-replay-password" } },
    { tool: "web_fill", args: { view: "web", value: "***" } },
    { tool: "web_fill", args: { view: "web", value: "{{ secrets.password }}" } },
    { tool: "web_fill", args: { view: "web", value: "{{SECRETS.password}}" } },
    {
      tool: "web_click",
      args: { view: "web" },
      target: { layer: "semantic", label: "{{secrets.password}}" },
    },
  ] as ReplayCommand[])
    expect(await replay([command, bad])).toMatchObject({ ok: false });
  expect(await page().evaluate("Boolean(window.wrong)")).toBe(false);
  expect(
    await replay([
      {
        tool: "web_fill",
        args: { view: "web", value: "{{secrets.password}}" },
        target: { layer: "semantic", label: "Password" },
      },
    ])
  ).toEqual({ ok: true });
  expect(await page().getByLabel("Password").inputValue()).toBe("fake-replay-password");
  expect(JSON.stringify(events)).not.toContain("fake-replay-password");
});
it("lets an explicit wait exceed the semantic lookup ceiling", async () => {
  await page().setContent('<script>setTimeout(()=>document.body.append("Ready"), 5300)</script>');
  expect(await replay([{ tool: "web_wait_for", args: { view: "web", text: "Ready" } }])).toEqual({
    ok: true,
  });
}, 12000);
it("checks both drag endpoints before replaying the pointer path", async () => {
  await page().setContent(
    '<canvas width="400" height="200" onmousedown="window.drags=(window.drags||0)+1"></canvas>'
  );
  const command = await record("screen_drag", { from: [60, 40], to: [300, 40] });
  expect(command.target).toMatchObject({ layer: "pixel", end: { x: 300, y: 40 } });
  expect(await replay([command])).toEqual({ ok: true });
  await page()
    .locator("canvas")
    .evaluate((node) => {
      (node as HTMLCanvasElement).getContext("2d")!.fillRect(250, 0, 100, 100);
    });
  expect(await replay([command])).toMatchObject({ ok: false });
  expect(await page().evaluate("window.drags")).toBe(2);
});
it("cancels lookup without executing a later command", async () => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 100);
  try {
    await expect(
      gateway.replay(
        {
          actor: "alice",
          step: "send",
          commands: [
            {
              tool: "web_click",
              args: { view: "web" },
              target: { layer: "semantic", role: "button", name: "Missing" },
            },
          ],
          postconditions: [{ type: "web.visible", text: "Ready" }],
        },
        { emit, signal: controller.signal },
        check
      )
    ).rejects.toThrow();
    expect(check).not.toHaveBeenCalled();
  } finally {
    clearTimeout(timer);
  }
});
it("stops at the first failure and preserves the command index and postcondition failure", async () => {
  expect(
    await replay([
      { tool: "web_wait_for", args: { view: "foreign", text: "Ready" } },
      { tool: "web_click", args: { view: "web" }, target: { layer: "semantic", label: "Never" } },
    ])
  ).toMatchObject({ ok: false, commandIndex: 0, retrySafe: false, completed: [] });
  check.mockResolvedValueOnce({ passed: false, evidence: {} });
  expect(await replay([])).toMatchObject({
    ok: false,
    commandIndex: 0,
    reason: "Replay postcondition failed",
  });
});

it("returns fresh prefix targets without repeating a completed mutation when the next target changes", async () => {
  await page().setContent('<button onclick="window.hits=(window.hits||0)+1">Send</button>');
  const first = await record("web_click", { ref: await ref("Send") });
  const result = await replay([
    first,
    {
      tool: "web_click",
      args: { view: "web" },
      target: { layer: "semantic", role: "button", name: "Missing" },
    },
  ]);
  expect(result).toMatchObject({
    ok: false,
    commandIndex: 1,
    retrySafe: true,
    completed: [{ target: { layer: "semantic", name: "Send" } }],
  });
  if (result.ok) throw new Error("Expected changed target failure");
  expect(result.completed?.[0].target).not.toHaveProperty("ref");
  expect(result.completed?.[0].target?.crop).not.toBe(first.target?.crop);
  expect(await page().evaluate("window.hits")).toBe(2);
}, 10000);
