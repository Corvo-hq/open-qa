import { expect, it } from "vitest";
import { compile } from "./compile";
import { parseFlow } from "./flow";
const base = {
  key: "discord",
  name: "Discord",
  story: "Read a report",
  actors: { alice: { views: ["chat", "web"] } },
  views: {
    chat: { surface: "discord", chat: "{{lease.discord.channel}}" },
    web: { surface: "web", start: "/" },
  },
};
it("compiles Discord card checks and selects their rendered view", () => {
  const plan = compile(
    parseFlow({
      ...base,
      steps: [
        {
          do: "Use discord_open_button to open the report URL",
          expect: [
            {
              "discord.message": {
                contains: "{{run.marker}}",
                embed_title: "Recovered",
                has_button: "Open report",
                within: "2s",
              },
            },
          ],
        },
      ],
    })
  );
  expect(plan.lanes[0]?.steps[0]?.expect[0]).toMatchObject({
    type: "discord.message",
    view: "chat",
    embed_title: "Recovered",
  });
});
it.each([
  "Type /steer in the channel",
  "Use the /stop command",
  "press /stop",
  "Enter /stop",
  "Reply to the card in Discord",
  "Post a reply in Discord",
  "Respond to the Discord card",
  "Click the Retry button on the card",
  "在 Discord 回覆這則訊息",
  "回覆卡片",
  "Please reply to the Discord card",
  "You should respond to the card in Discord",
  "Read the card, then post a reply in Discord",
  "請在 Discord 回覆卡片",
  "讀完卡片，然後回覆卡片",
  "discord_send",
  "discord_click_button",
  "Run /stop in Discord",
  "Send a slash command",
  "Press an interaction button",
  "在 Discord 送出訊息",
  "Send a message in Discord",
  "在 Discord 執行 /stop",
  "按下互動按鈕",
  "點擊 custom_id 按鈕",
])("rejects unsupported Discord operations at validation: %s", (action) => {
  expect(() => compile(parseFlow({ ...base, steps: [{ do: action }] }))).toThrow(
    "Discord supports observation and URL buttons only"
  );
});
it("requires a channel binding for Discord views", () => {
  expect(() =>
    compile(
      parseFlow({
        ...base,
        views: { chat: { surface: "discord" } },
        actors: { alice: { views: ["chat"] } },
        steps: [{ do: "Read" }],
      })
    )
  ).toThrow("Discord views require chat");
});

it.each([
  "Wait for Sample app to post the alert card to Discord",
  "Confirm the reply card appears",
  "等 Sample app 在 Discord 回覆調查結果",
  "等待卡片出現，確認 Discord 的回覆內容",
  "Use the /report page",
  "Wait for post to appear in the card",
  "Confirm Sample app responds to the Discord card",
  "Wait for Sample app to post to Discord, then read the card",
  "等待 Sample app 回覆卡片",
])("allows Discord observation instructions at validation: %s", (action) => {
  expect(() => compile(parseFlow({ ...base, steps: [{ do: action }] }))).not.toThrow();
});
