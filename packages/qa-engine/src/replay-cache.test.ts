import { expect, it } from "vitest";
import {
  composeHealedCommands,
  normalizeActions,
  replayCacheKey,
  replayTargetOriginHash,
} from "./replay-cache";
import type { ReplayCommand } from "./replay-cache";
import { SecretRedactor } from "./secret-redactor";
import type { JsonObject, RunEvent } from "./protocol";

const action = (extra: Partial<Extract<RunEvent, { kind: "action" }>> = {}): RunEvent => ({
  seq: 1,
  t: 0,
  kind: "action",
  by: "agent",
  actor: "visitor",
  step: "open",
  tool: "web_click",
  args: { view: "web", ref: "e12" },
  ok: true,
  ms: 1,
  target: { layer: "semantic", ref: "e12", role: "button", name: "Open" },
  ...extra,
});
it("removes observations and failed retries without dropping repeated successful clicks", () => {
  expect(
    normalizeActions(
      [action({ tool: "view_snapshot" }), action({ ok: false }), action(), action({ seq: 2 })],
      new SecretRedactor()
    )
  ).toEqual([
    {
      tool: "web_click",
      args: { view: "web" },
      target: { layer: "semantic", role: "button", name: "Open" },
    },
    {
      tool: "web_click",
      args: { view: "web" },
      target: { layer: "semantic", role: "button", name: "Open" },
    },
  ]);
});
it("preserves named secret references but rejects literal and encoded secrets, including keys", () => {
  const redactor = new SecretRedactor();
  redactor.add(["fake-password"]);
  expect(
    normalizeActions(
      [action({ tool: "web_fill", args: { value: "{{secrets.password}}" } })],
      redactor
    )?.[0].args
  ).toEqual({ value: "{{secrets.password}}" });
  const privateArgs: JsonObject[] = [
    { value: "fake-password" },
    { value: btoa("fake-password") },
    { "fake-password": "x" },
  ];
  for (const args of privateArgs)
    expect(normalizeActions([action({ args })], redactor)).toBeUndefined();
});
it("retains pixel mapping, crop provenance and explicit waits", () => {
  const target = {
    layer: "pixel" as const,
    x: 100,
    y: 80,
    viewport: { width: 1000, height: 800 },
    image: { width: 800, height: 640 },
    scale: { x: 0.8, y: 0.8 },
    crop: "shots/42-target.webp",
    path: [
      { x: 100, y: 80, t: 0 },
      { x: 200, y: 80, t: 20 },
    ],
  };
  expect(
    normalizeActions(
      [
        action({
          tool: "screen_drag",
          args: { view: "web", from: [100, 80], to: [200, 80] },
          target,
        }),
        action({
          seq: 2,
          tool: "web_wait_for",
          args: { view: "web", text: "Ready" },
          target: undefined,
        }),
      ],
      new SecretRedactor()
    )
  ).toEqual([
    { tool: "screen_drag", args: { view: "web", from: [100, 80], to: [200, 80] }, target },
    { tool: "web_wait_for", args: { view: "web", text: "Ready" } },
  ]);
});
it("does not merge failed attempts across intervening mutations", () => {
  expect(
    normalizeActions(
      [
        action({ ok: false }),
        action({ seq: 2, tool: "web_reload", args: { view: "web" } }),
        action({ seq: 3 }),
      ],
      new SecretRedactor()
    )
  ).toBeUndefined();
});
it("fails closed for missing semantic targets, selectors and masked data", () => {
  for (const event of [
    action({ target: undefined }),
    action({ args: { selector: "#save" } }),
    action({ args: { value: "***" } }),
  ])
    expect(normalizeActions([event], new SecretRedactor())).toBeUndefined();
});
it("uses unambiguous keys and isolates actor roles, personas and target origins", () => {
  const base = {
    flowKey: "smoke",
    stepHash: "a".repeat(64),
    actor: "visitor",
    persona: "quick",
    targetOriginHash: replayTargetOriginHash("https://staging.example.test/app"),
  };
  expect(replayCacheKey(base)).not.toBe(replayCacheKey({ ...base, persona: "slow" }));
  expect(replayCacheKey(base)).not.toBe(replayCacheKey({ ...base, actor: "admin" }));
  expect(replayCacheKey(base)).not.toBe(
    replayCacheKey({
      ...base,
      targetOriginHash: replayTargetOriginHash("https://prod.example.test/app"),
    })
  );
  expect(base.targetOriginHash).toMatch(/^[a-f0-9]{64}$/);
  expect(
    replayTargetOriginHash(
      "https://user:fake-password@staging.example.test/other?token=fake-token#fragment"
    )
  ).toBe(base.targetOriginHash);
});
it("keeps channel mutations and waits but removes channel reads", () => {
  const commands = normalizeActions(
    [
      action({ tool: "telegram_read" }),
      action({ tool: "telegram_send", args: { view: "chat", text: "Hello" }, target: undefined }),
      action({
        tool: "telegram_wait_for",
        args: { view: "chat", text: "Ready" },
        target: undefined,
      }),
      action({
        tool: "telegram_open_button",
        args: { view: "chat", text: "Open", page: "web" },
        target: undefined,
      }),
    ],
    new SecretRedactor()
  );
  expect(commands?.map(({ tool }) => tool)).toEqual([
    "telegram_send",
    "telegram_wait_for",
    "telegram_open_button",
  ]);
});

it("removes only the leading repeated completed prefix, detects later overlap and keeps a distinct repair", () => {
  const prefix: ReplayCommand[] = [
    {
      tool: "web_fill",
      args: { view: "web", value: "Alice" },
      target: { layer: "semantic", role: "textbox", name: "Name" },
    },
    {
      tool: "web_fill",
      args: { view: "web", value: "{{secrets.password}}" },
      target: { layer: "semantic", role: "textbox", name: "Password" },
    },
  ];
  const click: ReplayCommand = {
    tool: "web_click",
    args: { view: "web" },
    target: { layer: "semantic", role: "button", name: "Log in" },
  };
  const fresh: ReplayCommand = {
    ...prefix[0],
    args: { value: "Alice", view: "web" },
    target: { layer: "semantic", role: "textbox", name: "Name", crop: "shots/new.webp" },
  };
  expect(composeHealedCommands(prefix, [fresh, prefix[1], click])).toEqual({
    commands: [...prefix, click],
    overlap: true,
  });
  expect(composeHealedCommands(prefix, [...prefix, click])).toEqual({
    commands: [...prefix, click],
    overlap: true,
  });
  expect(composeHealedCommands(prefix, [prefix[1], click])).toEqual({
    commands: [...prefix, click],
    overlap: true,
  });
  expect(composeHealedCommands(prefix, [click])).toEqual({
    commands: [...prefix, click],
    overlap: false,
  });
  expect(composeHealedCommands(prefix, [click, prefix[0]])).toEqual({
    commands: [...prefix, click, prefix[0]],
    overlap: true,
  });
  const changedValue: ReplayCommand = { ...prefix[0], args: { view: "web", value: "Bob" } };
  expect(composeHealedCommands(prefix, [changedValue, click])).toEqual({
    commands: [...prefix, changedValue, click],
    overlap: true,
  });
  expect(composeHealedCommands([], [click, click])).toEqual({
    commands: [click, click],
    overlap: false,
  });
});

it("deduplicates drag repairs across old caches and changed endpoint mask attestations", () => {
  const base = {
    layer: "pixel" as const,
    x: 10,
    y: 10,
    viewport: { width: 100, height: 100 },
    image: { width: 100, height: 100 },
    end: { x: 20, y: 20, crop: "shots/end.png" },
  };
  const command = {
    tool: "screen_drag" as const,
    args: { view: "web", from: [10, 10], to: [20, 20] },
    target: base,
  };
  const fresh = {
    ...command,
    target: { ...base, cropMasked: true, end: { ...base.end, cropMasked: true } },
  };
  for (const prefix of [
    command,
    { ...fresh, target: { ...fresh.target, cropMasked: false } },
    { ...fresh, target: { ...fresh.target, end: { ...fresh.target.end, cropMasked: false } } },
  ])
    expect(composeHealedCommands([prefix], [fresh])).toEqual({ commands: [prefix], overlap: true });
});
