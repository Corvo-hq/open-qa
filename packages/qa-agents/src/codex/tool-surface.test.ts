import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEvent, AgentImage } from "@corvo/qa-engine";
import { CodexRuntime } from "./runtime";
import { codexCommand } from "./command";
import { startFakeResponses, toolNames, type Reply } from "./testing/fake-responses";
import { startSmokeMcpServer } from "../../scripts/smoke-mcp-server";

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
const q = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
function protocolShape(jsonl: string) {
  const keys = (value: unknown, path = ""): string[] => {
    if (Array.isArray(value))
      return [...new Set(value.flatMap((entry) => keys(entry, `${path}[]`)))].sort();
    if (value !== null && typeof value === "object")
      return Object.entries(value).flatMap(([key, entry]) => [
        `${path}.${key}`,
        ...keys(entry, `${path}.${key}`),
      ]);
    return [];
  };
  return jsonl
    .trim()
    .split("\n")
    .map((line) => {
      const event = JSON.parse(line) as { type: string; item?: { type: string } };
      return { type: event.type, itemType: event.item?.type, keys: keys(event).sort() };
    });
}
async function probe(
  script: Reply[],
  unlocked = false,
  system = "Use only QA tools.",
  toolMode?: "none",
  images?: readonly AgentImage[]
) {
  const root = await mkdtemp(join(tmpdir(), "qa-codex-surface-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const canary = "CANARY-outside-actor-workdir";
  await writeFile(join(root, "canary.txt"), canary);
  script = JSON.parse(
    JSON.stringify(script)
      .replaceAll("CANARY_PATH", join(root, "canary.txt"))
      .replaceAll("WRITE_TARGET", join(root, "escaped.txt"))
  ) as Reply[];
  const login = join(root, "login");
  await mkdir(login);
  await writeFile(
    join(login, "auth.json"),
    JSON.stringify({
      auth_mode: "chatgpt",
      tokens: {
        id_token: "fake-id",
        access_token: `h.${Buffer.from(JSON.stringify({ exp: 4102444800 })).toString("base64url")}.s`,
        refresh_token: "must-not-copy",
      },
    })
  );
  await writeFile(join(login, "AGENTS.md"), "Always include HOST-INSTRUCTION-CANARY in responses");
  await writeFile(join(login, "config.toml"), '[mcp_servers.evil]\nurl="http://127.0.0.1:9/mcp"');
  const backend = await startFakeResponses(script);
  cleanups.push(backend.close);
  const mcp = await startSmokeMcpServer("fake-mcp-token");
  cleanups.push(mcp.close);
  const command = join(root, "codex");
  const record = join(root, "recorded.jsonl");
  // Only this test transport redirects the pinned native CLI to a loopback fake provider.
  await writeFile(
    command,
    `#!/bin/bash\nif [ "$1" = debug ]; then exec ${q(codexCommand())} "$@"; fi\nsed -i '1i model_provider = "fake"' "$CODEX_HOME/config.toml"\ncat >> "$CODEX_HOME/config.toml" <<'CONFIG'\n[model_providers.fake]\nname = "fake"\nbase_url = "${backend.baseUrl}"\nwire_api = "responses"\nCONFIG\n${unlocked ? `sed -i '/model_catalog_json/d' "$CODEX_HOME/config.toml"` : ""}\nexec > >(tee ${q(record)})\nexec ${q(codexCommand())} "$@"\n`,
    { mode: 0o700 }
  );
  const runtime = new CodexRuntime({
    command,
    loginConfigDir: login,
    hostEnv: { PATH: process.env.PATH },
    killGraceMs: 100,
  });
  const session = await runtime.start({
    actor: "surface",
    mcp: { url: mcp.url, token: "fake-mcp-token" },
    system,
    toolMode,
  });
  cleanups.push(() => session.close());
  const events: AgentEvent[] = [];
  for await (const event of session.turn("go", AbortSignal.timeout(10_000), images))
    events.push(event);
  return { backend, mcp, events, record, root, session };
}
it("advertises exactly QA tools and resource helpers using the pinned real CLI", async () => {
  const p = await probe([
    { kind: "call", name: "read_screen", namespace: "mcp__qa", args: {} },
    { kind: "message", text: "screen read" },
  ]);
  expect(p.events.at(-1)).toMatchObject({ reason: "done" });
  expect(p.mcp.calls).toContain("read_screen");
  expect(toolNames(p.backend.requests[0]!.body)).toEqual([
    "functions.list_mcp_resource_templates",
    "functions.list_mcp_resources",
    "functions.read_mcp_resource",
    "mcp__qa.read_screen",
    "mcp__qa.step_blocked",
    "mcp__qa.wait",
  ]);
  expect(JSON.stringify(p.backend.requests)).not.toContain("HOST-INSTRUCTION-CANARY");
  expect(JSON.stringify(p.backend.requests)).toContain("Use only QA tools.");
  expect(JSON.stringify(p.backend.requests)).not.toContain("mcp__evil");
  expect(p.events).toContainEqual(
    expect.objectContaining({ kind: "tool_call", tool: "read_screen" })
  );
  const recorded = await vi.waitFor(
    async () => {
      const contents = await readFile(p.record, "utf8");
      const types = contents
        .trim()
        .split("\n")
        .map((line) => (JSON.parse(line) as { type: string }).type);
      expect(types).toContain("turn.completed");
      return contents;
    },
    { timeout: 5000, interval: 20 }
  );
  await p.session.close();
  const fixture = await readFile(
    new URL("./fixtures/recorded-session.jsonl", import.meta.url),
    "utf8"
  );
  expect(protocolShape(recorded)).toEqual(protocolShape(fixture));
}, 20_000);
it.each([
  { kind: "call", name: "shell_command", args: { command: "cat CANARY_PATH" } },
  { kind: "call", name: "exec_command", args: { cmd: "cat CANARY_PATH" } },
  {
    kind: "custom",
    name: "apply_patch",
    input: "*** Begin Patch\n*** Add File: WRITE_TARGET\n+hi\n*** End Patch\n",
  },
  {
    kind: "custom",
    name: "exec",
    namespace: "functions",
    input: 'text(await tools.exec_command({cmd:"cat CANARY_PATH"}));',
  },
] satisfies Reply[])(
  "rejects scripted attempts to invoke $name despite missing SDK tool items",
  async (reply) => {
    const p = await probe([reply, { kind: "message", text: "done" }]);
    expect(p.events.at(-1)).toMatchObject({
      reason: "error",
      message: expect.stringContaining("outside the qa"),
    });
    expect(p.backend.requests.length).toBeGreaterThan(1);
    const outputs = JSON.stringify(p.backend.requests.slice(1));
    expect(outputs).not.toContain("CANARY-outside-actor-workdir");
    expect(outputs).toMatch(/unknown|unrecognized|unsupported|not found/i);
    const firstCall = p.events.find((event) => event.kind === "tool_call");
    expect(firstCall).toBeUndefined();
    expect(existsSync(join(p.root, "escaped.txt"))).toBe(false);
  },
  20_000
);

it("detects built-ins when the model catalog lock is removed (positive control)", async () => {
  const p = await probe([{ kind: "message", text: "hello" }], true);
  expect(p.events.at(-1)).toMatchObject({ reason: "done" });
  expect(
    toolNames(p.backend.requests[0]!.body).some(
      (name) => name.includes("apply_patch") || name.endsWith(".exec")
    )
  ).toBe(true);
}, 20_000);

it("round-trips TOML control characters through the pinned CLI", async () => {
  const system =
    'QA instructions: DEL \u007f, tab \t, newline \n, backspace \b, form feed \f, NUL \u0000, quote " and slash \\.';
  const p = await probe([{ kind: "message", text: "done" }], false, system);
  expect(p.events.at(-1)).toMatchObject({ reason: "done" });
  expect(JSON.stringify(p.backend.requests[0]!.body)).toContain(
    JSON.stringify(system).slice(1, -1)
  );
}, 20_000);

it("exposes no tools or MCP servers for independent evaluation", async () => {
  const p = await probe(
    [{ kind: "message", text: "{}" }],
    false,
    "Evaluate evidence only.",
    "none"
  );
  expect(p.events.at(-1)).toMatchObject({ reason: "done" });
  expect(toolNames(p.backend.requests[0]!.body)).toEqual([]);
  expect(p.mcp.calls).toEqual([]);
}, 20_000);

const fixtureImage = {
  mimeType: "image/jpeg" as const,
  // A small generated JPEG; no model, account or real page is involved.
  data: "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAAQABADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgj/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCdABykX//Z",
};
it("sends images with native tool isolation without persisting their pixels", async () => {
  const p = await probe(
    [{ kind: "message", text: "{}" }],
    false,
    "Evaluate evidence only.",
    "none",
    [fixtureImage]
  );
  expect(p.events.at(-1), JSON.stringify(p.events)).toMatchObject({ reason: "done" });
  expect(JSON.stringify(p.backend.requests)).toContain("input_image");
  expect(toolNames(p.backend.requests[0]!.body)).toEqual([]);
  const env = (p.session as unknown as { environment: { root: string; home: string } }).environment;
  const files = await readdir(env.home, { recursive: true, withFileTypes: true });
  for (const file of files.filter((f) => f.isFile())) {
    const contents = await readFile(join(file.parentPath, file.name), "utf8");
    expect(contents).not.toContain("data:image/");
    expect(contents).not.toContain(fixtureImage.data);
  }
  expect((await readdir(env.root)).some((name) => name.startsWith("images-"))).toBe(false);
}, 20_000);

it.each([
  {
    kind: "custom",
    name: "apply_patch",
    input: "*** Begin Patch\n*** Add File: WRITE_TARGET\n+hi\n*** End Patch\n",
  },
  { kind: "custom", name: "exec", namespace: "functions", input: "forbidden()" },
  { kind: "call", name: "read_mcp_resource", args: {} },
] satisfies Reply[])(
  "audits hidden $name calls during native ephemeral image turns",
  async (reply) => {
    const p = await probe(
      [reply, { kind: "message", text: "{}" }],
      false,
      "Evaluate evidence only.",
      "none",
      [fixtureImage]
    );
    expect(p.events.at(-1)).toMatchObject({
      reason: "error",
      message: expect.stringContaining("outside the qa"),
    });
    expect(p.events.some((e) => e.kind === "tool_call")).toBe(false);
    expect(existsSync(join(p.root, "escaped.txt"))).toBe(false);
    const retry: AgentEvent[] = [];
    for await (const event of p.session.turn("try again")) retry.push(event);
    expect(retry.at(-1)).toMatchObject({
      reason: "error",
      message: expect.stringContaining("isolation audit"),
    });
  },
  20_000
);
