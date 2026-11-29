import { describe, expect, it } from "vitest";
import { initViolation, parseStreamLine, TurnNormalizer, type StreamMessage } from "./stream";

const result = (fields: Partial<StreamMessage>): StreamMessage => ({
  type: "result",
  subtype: "success",
  is_error: false,
  usage: { input_tokens: 1, output_tokens: 2 },
  ...fields,
});

describe("TurnNormalizer", () => {
  it("keeps unconfirmed calls and tool errors waiting for stage evidence", () => {
    const normalizer = new TurnNormalizer(0);
    expect(
      normalizer.push({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "missing", name: "mcp__qa__web_click", input: {} },
            { type: "tool_use", id: "error", name: "mcp__qa__web_click", input: {} },
          ],
        },
      })
    ).toEqual([]);
    expect(
      normalizer.push({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "error", is_error: true }] },
      })
    ).toEqual([{ kind: "tool_call", id: "error", tool: "web_click", args: {} }]);
    expect(normalizer.push(result({}))[0]).toEqual({
      kind: "tool_call",
      id: "missing",
      tool: "web_click",
      args: {},
    });
  });
  it("distinguishes rejected proposals from stage actions and deduplicates tool IDs", () => {
    const normalizer = new TurnNormalizer(0);
    const proposal = (id: string, name: string): StreamMessage => ({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: `mcp__qa__${name}`, input: {} }] },
    });
    const events = [
      ...normalizer.push(proposal("rejected", "step_blocked")),
      ...normalizer.push({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "rejected", is_error: true }] },
        tool_result_meta: [{ id: "rejected", non_execution_kind: "user-rejected" }],
      }),
      ...normalizer.push(proposal("done", "step_done")),
      ...normalizer.push(proposal("done", "step_done")),
      ...normalizer.push({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: "done" }] },
      }),
      ...normalizer.push(result({})),
    ];
    expect(events.filter((event) => event.kind === "tool_call")).toEqual([
      { kind: "tool_call", id: "rejected", tool: "step_blocked", args: {}, executed: false },
      { kind: "tool_call", id: "done", tool: "step_done", args: {} },
    ]);
    expect(events.at(-1)).toEqual({ kind: "turn_end", reason: "done" });
  });

  it("marks a QA call to a tool Claude Code does not have as not executed, in order", () => {
    const normalizer = new TurnNormalizer(0);
    const missing = (name: string) =>
      `<tool_use_error>Error: No such tool available: ${name}</tool_use_error>`;
    const events = [
      ...normalizer.push({
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: "click", name: "mcp__qa__web_click", input: {} },
            { type: "tool_use", id: "made-up", name: "mcp__qa__screen_screenshot_placeholder" },
            { type: "tool_use", id: "blocked", name: "mcp__qa__step_blocked", input: {} },
            { type: "tool_use", id: "quoted", name: "mcp__qa__view_text", input: {} },
            { type: "tool_use", id: "flushed", name: "mcp__qa__read_screen", input: {} },
          ],
        },
      }),
      ...normalizer.push({
        type: "user",
        message: {
          content: [
            { type: "tool_result", tool_use_id: "click", is_error: true, content: "Timed out" },
            {
              type: "tool_result",
              tool_use_id: "made-up",
              is_error: true,
              content: [{ type: "text", text: missing("mcp__qa__screen_screenshot_placeholder") }],
            },
            {
              type: "tool_result",
              tool_use_id: "blocked",
              is_error: true,
              content: missing("mcp__qa__other_tool"),
            },
            {
              type: "tool_result",
              tool_use_id: "quoted",
              is_error: true,
              content: `Page says: ${missing("mcp__qa__view_text")}`,
            },
          ],
        },
      }),
      ...normalizer.push(result({})),
    ];
    expect(events.filter((event) => event.kind === "tool_call")).toEqual([
      { kind: "tool_call", id: "click", tool: "web_click", args: {} },
      {
        kind: "tool_call",
        id: "made-up",
        tool: "screen_screenshot_placeholder",
        args: {},
        executed: false,
      },
      { kind: "tool_call", id: "blocked", tool: "step_blocked", args: {} },
      { kind: "tool_call", id: "quoted", tool: "view_text", args: {} },
      { kind: "tool_call", id: "flushed", tool: "read_screen", args: {} },
    ]);
    expect(events.at(-1)).toEqual({ kind: "turn_end", reason: "blocked" });
  });

  it("omits price estimates on subscription logins while preserving tokens", () => {
    expect(new TurnNormalizer(0, false).usage(result({ total_cost_usd: 9 }))).toEqual({
      kind: "usage",
      inputTokens: 1,
      outputTokens: 2,
    });
  });
  it("maps turn limits to budget and other failures to error", () => {
    const end = (fields: Partial<StreamMessage>) => new TurnNormalizer(0).push(result(fields))[1];
    expect(end({ subtype: "error_max_turns", is_error: true })).toEqual({
      kind: "turn_end",
      reason: "budget",
      message: "error_max_turns",
    });
    expect(end({ subtype: "error_max_budget_usd", is_error: true })).toMatchObject({
      reason: "budget",
    });
    expect(end({ is_error: true, result: "Not logged in · Please run /login" })).toEqual({
      kind: "turn_end",
      reason: "error",
      message: "Not logged in · Please run /login",
    });
    expect(end({ subtype: "error_during_execution", errors: ["a", "b"] })).toMatchObject({
      reason: "error",
      message: "a; b",
    });
  });

  it("keeps non-qa tool names whole so a clean-room breach stays visible", () => {
    const events = new TurnNormalizer(0).push({
      type: "assistant",
      message: {
        content: [
          { type: "tool_use", id: "t1", name: "Read", input: { file_path: "/etc/passwd" } },
          { type: "tool_use", id: "t2", name: "mcp__other__step_blocked", input: "x" },
        ],
      },
    });
    expect(events).toEqual([
      { kind: "tool_call", id: "t1", tool: "Read", args: { file_path: "/etc/passwd" } },
      { kind: "tool_call", id: "t2", tool: "mcp__other__step_blocked", args: {} },
    ]);
  });

  it("omits cost when the CLI reports none", () => {
    expect(new TurnNormalizer(0).push(result({}))[0]).toEqual({
      kind: "usage",
      inputTokens: 1,
      outputTokens: 2,
    });
  });
});

describe("initViolation", () => {
  const init = (fields: Partial<StreamMessage>): StreamMessage => ({
    type: "system",
    subtype: "init",
    tools: ["mcp__qa__read_screen"],
    mcp_servers: [{ name: "qa", status: "connected" }],
    ...fields,
  });
  it("accepts only the qa server and its tools", () => {
    expect(initViolation(init({}))).toBeUndefined();
    expect(initViolation(init({ tools: ["Grep"] }))).toContain("Grep");
    expect(
      initViolation(
        init({
          mcp_servers: [
            { name: "qa", status: "connected" },
            { name: "banana", status: "connected" },
          ],
        })
      )
    ).toContain("banana");
    expect(initViolation(init({ mcp_servers: [{ name: "qa", status: "failed" }] }))).toBe(
      "The qa MCP server did not connect (failed)"
    );
    expect(initViolation(init({ mcp_servers: [] }))).toContain("missing");
  });
});

it("skips lines that are not stream-json messages", () => {
  expect(parseStreamLine("")).toBeUndefined();
  expect(parseStreamLine("Warning: something")).toBeUndefined();
  expect(parseStreamLine('{"no":"type"}')).toBeUndefined();
  expect(parseStreamLine('{"type":"rate_limit_event"}')).toEqual({ type: "rate_limit_event" });
});

it("keeps a tool result whose error flag or content has an unexpected shape", () => {
  const line = JSON.stringify({
    type: "user",
    message: {
      content: [{ type: "tool_result", tool_use_id: "a", is_error: null, content: { x: 1 } }],
    },
  });
  expect(parseStreamLine(line)?.message?.content?.[0]).toMatchObject({ tool_use_id: "a" });
});
