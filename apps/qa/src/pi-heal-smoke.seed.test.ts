import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { startTestbed } from "../testbed/server";
import { runCommand } from "./run-command";
import { runPiHealTestbed } from "./pi-heal-smoke";

vi.mock("./run-command", () => ({ runCommand: vi.fn() }));
vi.mock("../testbed/server", () => ({ startTestbed: vi.fn() }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  { jsonrpc: "1.0", id: 1, result: { content: [] } },
  { jsonrpc: "2.0", id: 999, result: { content: [] } },
  { jsonrpc: "2.0", id: 1, result: { content: {} } },
  { jsonrpc: "2.0", id: 1, result: { content: [null] } },
  { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: 42 }] } },
  { jsonrpc: "2.0", id: 1, result: { content: [{ type: "text" }] } },
])("validates the seed MCP envelope before using its text: %j", async (envelope) => {
  const root = await mkdtemp(join(tmpdir(), "qa-pi-heal-envelope-"));
  const close = vi.fn(async () => {});
  vi.mocked(startTestbed).mockResolvedValue({
    origin: "http://127.0.0.1:9",
    renameSignIn: vi.fn(),
    close,
  });
  vi.stubEnv("OPENAI_API_KEY", "fake-testbed-only-key");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1");
  vi.stubEnv("QA_DATABASE_URL", undefined);
  vi.stubEnv("QA_HEAL_DISCORD_CHANNEL_ID", undefined);
  const text = JSON.stringify({ ok: true, data: { text: "snapshot" }, ms: 0 });
  // Version/id cases include an otherwise valid tool result: the old assertion accepted them.
  const reply =
    Array.isArray(envelope.result.content) && envelope.result.content.length === 0
      ? { ...envelope, result: { content: [{ type: "text", text }] } }
      : envelope;
  vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(reply));
  vi.mocked(runCommand).mockImplementationOnce(async (_cwd, _options, adapters) => {
    const session = await adapters!.runtime!.start({
      actor: "visitor",
      system: "Local seed",
      mcp: { url: "http://127.0.0.1:9/mcp", token: "fake-mcp-token" },
    });
    for await (const event of session.turn("seed")) {
      expect(event.kind).toBe("tool_call");
      break;
    }
    return 0;
  });
  try {
    await expect(runPiHealTestbed("fake-cheap", root)).rejects.toBeInstanceOf(ZodError);
    expect(close).toHaveBeenCalledOnce();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
