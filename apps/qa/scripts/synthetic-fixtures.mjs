import { readFile, writeFile } from "node:fs/promises";
import { URL, fileURLToPath } from "node:url";
import process from "node:process";
import { format } from "prettier";

const root = new URL("../../../", import.meta.url);
const check = process.argv.includes("--check");
const outputs = new Map();
const json = (path, value) => outputs.set(path, JSON.stringify(value, null, 2) + "\n");
const jsonl = (path, values) =>
  outputs.set(path, values.map((v) => JSON.stringify(v)).join("\n") + "\n");

const init = {
  type: "system",
  subtype: "init",
  tools: ["mcp__qa__read_screen", "mcp__qa__step_blocked", "mcp__qa__wait"],
  mcp_servers: [{ name: "qa", status: "connected" }],
};
const assistant = (...content) => ({ type: "assistant", message: { content } });
const text = (text) => ({ type: "text", text });
const tool = (id, name, input = {}) => ({ type: "tool_use", id, name: `mcp__qa__${name}`, input });
const result = (total_cost_usd, usage = {}) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  total_cost_usd,
  usage,
});
const rateLimit = (uuid) => ({
  type: "rate_limit_event",
  uuid,
  rate_limit_info: {
    status: "allowed",
    resetsAt: 3600,
    rateLimitType: "five_hour",
    overageStatus: "disabled",
    overageDisabledReason: "synthetic example",
    isUsingOverage: false,
    unifiedWindows: {
      five_hour: { utilization: 0.1, resetsAt: 3600, status: "allowed" },
      seven_day: { utilization: 0.01, resetsAt: 604800, status: "allowed" },
    },
  },
});
jsonl(
  "packages/qa-agents/src/claude-code/fixtures/recorded-session.jsonl",
  [
    init,
    assistant(tool("synthetic-read", "read_screen")),
    {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "synthetic-read", content: "The screen shows 5226." },
        ],
      },
    },
    assistant(text("5226")),
    rateLimit("00000000-0000-4000-8000-000000000002"),
    result(0.0092991, {
      input_tokens: 4,
      output_tokens: 38,
      cache_read_input_tokens: 4191,
      cache_creation_input_tokens: 2123,
    }),
    init,
    assistant(text("5227")),
    rateLimit("00000000-0000-4000-8000-000000000003"),
    result(0.0098545),
    init,
    assistant(tool("synthetic-block", "step_blocked", { reason: "login page missing" })),
    result(0.01),
    init,
    assistant(tool("synthetic-wait", "wait", { ms: 120000 })),
    {
      type: "control_response",
      response: { subtype: "success", request_id: "synthetic-interrupt" },
    },
    {
      type: "user",
      message: {
        content: [
          {
            type: "tool_result",
            tool_use_id: "synthetic-wait",
            is_error: true,
            content: "Interrupted synthetic wait",
          },
        ],
      },
      tool_result_meta: [{ id: "synthetic-wait", non_execution_kind: "user-rejected" }],
    },
    {
      type: "user",
      message: { role: "user", content: [text("[Request interrupted by user for tool use]")] },
      parent_tool_use_id: null,
      uuid: "00000000-0000-4000-8000-000000000004",
      timestamp: "2000-01-01T00:00:00.000Z",
    },
    {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["Synthetic turn interrupted"],
      usage: { output_tokens: 55 },
      total_cost_usd: 0.01,
    },
    init,
    assistant(text("PONG")),
    result(0.01),
  ].map((message) =>
    message.type === "control_response"
      ? message
      : { ...message, session_id: "00000000-0000-4000-8000-000000000001" }
  )
);
const item = {
  id: "item_0",
  type: "mcp_tool_call",
  server: "qa",
  tool: "read_screen",
  arguments: {},
};
jsonl("packages/qa-agents/src/codex/fixtures/recorded-session.jsonl", [
  { type: "thread.started", thread_id: "00000000-0000-4000-8000-000000000001" },
  { type: "turn.started" },
  { type: "item.started", item: { ...item, result: null, error: null, status: "in_progress" } },
  {
    type: "item.completed",
    item: {
      ...item,
      result: {
        content: [{ type: "text", text: "The screen shows the number 9368." }],
        structured_content: null,
      },
      error: null,
      status: "completed",
    },
  },
  { type: "item.completed", item: { id: "item_1", type: "agent_message", text: "screen read" } },
  {
    type: "turn.completed",
    usage: {
      input_tokens: 0,
      cached_input_tokens: 0,
      cache_write_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    },
  },
]);

const base = {
  from: { id: 1, is_bot: true, first_name: "Synthetic bot", username: "synthetic_bot" },
  chat: { id: -10, type: "supergroup", title: "Synthetic workshop" },
  date: 1,
};
const paragraph = (text) => ({ type: "paragraph", text });
function card(message_id, title) {
  const heading = `𝑊 ${title}`;
  const quote = "Workshop: paper boats\nSession: practice-01\nItems: 3\n";
  const text = `${heading}\n\n${quote}`;
  const start = heading.length + 2;
  return {
    ...base,
    message_id,
    text,
    entities: [
      { type: "bold", offset: 3, length: title.length },
      { type: "blockquote", offset: start, length: quote.length },
      ...["Workshop", "Session", "Items"].map((label) => ({
        type: "bold",
        offset: text.indexOf(label, start),
        length: label.length,
      })),
    ],
    reply_markup: {
      inline_keyboard: [
        [
          { text: "View instructions", url: "https://example.test/instructions" },
          { text: "Open workshop", url: "https://example.test/workshop" },
        ],
      ],
    },
  };
}
json("packages/qa-stage/src/fixtures/telegram/alert-intro.json", card(1, "Workshop ready"));
json("packages/qa-stage/src/fixtures/telegram/alert-finalize.json", card(2, "Workshop completed"));
json("packages/qa-stage/src/fixtures/telegram/chat-reply.json", {
  ...base,
  message_id: 3,
  rich_message: {
    blocks: [
      paragraph([
        { type: "bold", text: "Next step" },
        ": ",
        { type: "code", text: "foldPaper" },
        " makes a boat.",
      ]),
      {
        type: "list",
        items: [
          { label: "•", blocks: [paragraph("Prepare 3 sheets of paper")] },
          { label: "•", blocks: [paragraph(["Choose ", { type: "code", text: "blue" }])] },
        ],
      },
      { type: "pre", text: 'const boat = foldPaper("blue");', language: "ts" },
    ],
  },
});
const message = (message_id, blocks) => ({ ...base, message_id, rich_message: { blocks } });
json("packages/qa-stage/src/fixtures/telegram/reply-edits.json", [
  {
    kind: "sent",
    message: {
      ...base,
      message_id: 5,
      message_thread_id: 4,
      text: "How do I fold a paper boat?",
      reply_to_message: message(4, [paragraph([{ type: "bold", text: "Workshop linked" }])]),
    },
  },
  { kind: "received", message: message(6, [paragraph({ type: "italic", text: "Preparing…" })]) },
  {
    kind: "edited",
    message: {
      ...message(6, [paragraph("Fold the paper in half, then fold the corners inward.")]),
      edit_date: 2,
    },
  },
]);
json("packages/qa-stage/src/fixtures/telegram/rate-limit.json", {
  count: 25,
  ok: 25,
  firstWaitAt: 6,
  totalSec: 66,
  floodWaits: [{ method: "sendMessage", retryAfter: 41 }],
});
json("packages/qa-stage/src/fixtures/discord-messages.json", [
  {
    id: "123",
    channel_id: "456",
    type: 0,
    author: { id: "789", username: "Synthetic workshop", bot: true, global_name: null },
    timestamp: "2026-01-01T12:00:00Z",
    edited_timestamp: null,
    content: "qa-marker recovered",
    attachments: [],
    mentions: [],
    flags: 0,
    embeds: [
      {
        type: "rich",
        title: "Recovered",
        description: "Workshop delivery complete",
        fields: [{ name: "Status", value: "Resolved", inline: true }],
        footer: { text: "Synthetic fixture" },
      },
    ],
    components: [
      {
        type: 1,
        components: [
          { type: 2, style: 5, label: "Open report", url: "https://example.test/report" },
          { type: 2, style: 1, label: "Stop", custom_id: "fixture-stop" },
        ],
      },
    ],
  },
]);
json("packages/qa-stage/src/fixtures/email-invitation.json", {
  id: "synthetic-email-01",
  to: "member@example.test",
  from: "sender@example.test",
  date: 1,
  subject: "654321 sign-in code",
  text: "OTP 654321 https://example.test/join/path-secret?token=query-secret#fragment-secret",
  html: '<script>evil</script><img src="https://tracker.test"><p>OTP 654321</p><a href="https://example.test/join/path-secret?token=query-secret#fragment-secret">Accept &amp; join</a>',
});
json("apps/qa/examples/local-web/data.json", {
  accounts: [{ id: "visitor-01", name: "Avery Example", email: "avery@example.test" }],
  events: [{ id: "workshop-01", title: "Paper boat workshop", seats: 3 }],
});

let failures = 0;
for (const [path, raw] of outputs) {
  const content = path.endsWith(".json")
    ? await format(raw, { parser: "json", printWidth: 100 })
    : raw;
  const target = new URL(path, root);
  if (check) {
    if ((await readFile(target, "utf8").catch(() => "")) !== content) {
      process.stderr.write(`Generated fixture differs: ${path}\n`);
      failures++;
    }
  } else await writeFile(target, content);
}
if (failures) process.exitCode = 1;
else
  process.stdout.write(
    `${check ? "Verified" : "Rebuilt"} ${outputs.size} synthetic fixtures (${fileURLToPath(root)}).\n`
  );
