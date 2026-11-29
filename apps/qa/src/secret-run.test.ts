import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { SecretRedactor, type AgentRuntime } from "@corvo/qa-engine";
import { FakeExecutor, FakeStage, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { afterEach, expect, it, vi } from "vitest";
import { FileRunStore } from "./adapters/file-run-store";
import { scanRunArtifacts } from "./artifact-scan";
import { runCommand } from "./run-command";
import { readConsumerManifest } from "./hooks/consumer";
import { privateEnvSecrets } from "./engine";

const secret = "fake-only-K53-token:/+";
const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture(url = "http://127.0.0.1:1", recording = false) {
  const root = await mkdtemp(join(tmpdir(), "qa-secret-run-"));
  roots.push(root);
  await writeFile(
    join(root, "config.yaml"),
    `projectId: k53-fake\ntimeZone: UTC\ntargets:\n  local:\n    url: ${url}\n    allow: [127.0.0.1]\n${recording ? "    systems:\n      secrets: { test: QA_SELECTED_TOKEN }\n" : ""}`
  );
  if (recording)
    await writeFile(join(root, ".env.local"), `QA_SELECTED_TOKEN=${secret}\n`, { mode: 0o600 });
  await writeFile(
    join(root, "test.flow.yaml"),
    `key: fake.smoke\nname: Fake token smoke\ntier: T1\nstory: Read local fixture\nrecord: [${recording ? "rrweb" : ""}]\nactors:\n  visitor:\n    views: [web]\nviews:\n  web:\n    surface: web\nsteps:\n  - do: Read page\n    expect:\n      - web.visible:\n          text: Hello\n`
  );
  return root;
}

it("masks host chat credentials and selected stage form, console and replay secrets", async () => {
  const hostSecret = "fake-only-host-subscription-token";
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", hostSecret);
  const server = createServer((_req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(
      `<p>Hello ${secret}</p><label>Name<input value="${secret}"></label><script>setInterval(()=>{document.querySelector('input').value=${JSON.stringify(secret)}; document.querySelector('input').dispatchEvent(new Event('input',{bubbles:true}));console.log(${JSON.stringify(encodeURIComponent(secret))})},50)</script>`
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const root = await fixture(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, true);
    const lines: string[] = [];
    const runtime = new ScriptedRuntime([
      [
        { kind: "text", text: `Chat ${hostSecret.slice(0, 9)}` },
        { kind: "text", text: hostSecret.slice(9) },
        { kind: "turn_end", reason: "done" },
      ],
    ]);
    expect(
      await runCommand(root, { root, retries: 0 }, { runtime, output: (line) => lines.push(line) })
    ).toBe(0);
    const store = new FileRunStore(root);
    const [run] = await store.listRuns();
    expect(run.result?.verdict).toBe("passed");
    expect(run.run.metadata?.artifactScan).toMatchObject({ status: "passed", findings: [] });
    const redactor = new SecretRedactor();
    redactor.add([secret, hostSecret]);
    const scan = await scanRunArtifacts(root, run.run.id, redactor);
    expect(scan.status).toBe("passed");
    expect(Object.keys(scan.files)).toEqual(
      expect.arrayContaining(["report.html", "events.ndjson"])
    );
    expect(Object.keys(scan.files).some((file) => file.endsWith(".ndjson.gz"))).toBe(true);
    const events = await store.readEvents(run.run.id);
    expect(
      events
        .filter((event) => event.kind === "agent_text")
        .map((event) => event.text)
        .join("")
    ).toBe("Chat [redacted]");
    expect(
      redactor.contains(await readFile(join(root, "runs", run.run.id, "report.html"), "utf8"))
    ).toBe(false);
    expect(redactor.contains(lines.join("\n"))).toBe(false);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
}, 45_000);

it("blocks an intentionally leaked unreferenced artifact without changing the functional verdict", async () => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", secret);
  const root = await fixture();
  const store = new FileRunStore(root);
  const runtime: AgentRuntime = {
    id: "scripted",
    start: async () => ({
      async *turn() {
        const [run] = await store.listRuns();
        await writeFile(join(root, "runs", run.run.id, "leaked.txt"), secret);
        yield { kind: "turn_end", reason: "done" };
      },
      async close() {},
    }),
  };
  const lines: string[] = [];
  expect(
    await runCommand(
      root,
      { root, retries: 0 },
      {
        runtime,
        executor: new FakeExecutor(),
        connectStage: () => new FakeStage(undefined, [{ passed: true, evidence: {} }]),
        output: (line) => lines.push(line),
      }
    )
  ).toBe(2);
  const [run] = await store.listRuns();
  expect(run.result?.verdict).toBe("passed");
  expect(run.run.metadata?.artifactScan).toMatchObject({ status: "secret-leak", files: {} });
  expect(lines.join("\n")).toContain("artifact sharing blocked");
  expect(lines.join("\n")).not.toContain("report.html");
  expect(lines.join("\n")).not.toContain(secret);
});

it("keeps explicit short credentials while excluding unclassified short values and public identity", () => {
  expect(
    privateEnvSecrets({
      QA_RESOURCES: JSON.stringify({
        bot: {
          token: "abc",
          chatId: "123",
          guildId: "456",
          flag: "text",
          custom: ["agent", "fake-custom-secret"],
        },
      }),
      QA_RESOURCE_POOLS: JSON.stringify({
        accounts: { account: { password: "p", username: "public", label: "pass" } },
      }),
      QA_WEB_URL: "http://127.0.0.1",
      FEATURE: "1",
      QA_LITELLM_BASE_URL: "https://public.example.test",
      QA_GMAIL_ADDRESS: "fake@example.test",
      QA_PRODUCT_USERS: "fake@example.test",
      QA_TELEGRAM_BOT_12_USERNAME: "fake_public_bot",
      QA_TELEGRAM_GROUP_12_CHAT_ID: "-100000000000",
      QA_DISCORD_CHANNEL_ID: "1234567891234",
      QA_ENV_FILE: "/fake/public/path",
      QA_CUSTOM_TOKEN: "x",
      QA_CUSTOM_URL: "https://private.example.test",
    })
  ).toEqual([
    "abc",
    "fake-custom-secret",
    "p",
    "fake@example.test",
    "x",
    "https://private.example.test",
  ]);
});

it("keeps resolved model credentials on the host while masking runtime output", async () => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  const root = await fixture();
  const stage = new FakeStage(undefined, [{ passed: true, evidence: {} }]);
  const registered: string[] = [];
  Object.assign(stage, {
    addRedactions: async ({ values }: { values: string[] }) => {
      registered.push(...values);
      return { ok: true };
    },
  });
  const runtime: AgentRuntime = {
    id: "scripted",
    start: async () => {
      expect(registered).not.toContain(secret);
      return new ScriptedRuntime([
        [
          { kind: "text", text: secret },
          { kind: "turn_end", reason: "done" },
        ],
      ]).start({ actor: "visitor", mcp: { url: "http://fake", token: "fake" }, system: "" });
    },
  };
  expect(
    await runCommand(
      root,
      { root, retries: 0 },
      {
        executor: new FakeExecutor(),
        connectStage: () => stage,
        runtime,
        credentials: { resolve: async () => ({ mode: "env", env: { FAKE_TOKEN: secret } }) },
        output: () => {},
      }
    )
  ).toBe(0);
  const [run] = await new FileRunStore(root).listRuns();
  expect(JSON.stringify(await new FileRunStore(root).readEvents(run.run.id))).not.toContain(secret);
});

it("merges a consumer's static public env with framework exemptions without exposing private values", async () => {
  const root = await fixture();
  await mkdir(join(root, "hooks"));
  await writeFile(
    join(root, "hooks", "registry.ts"),
    "throw new Error('must not import consumer code');"
  );
  await writeFile(
    join(root, "hooks", "registry.json"),
    JSON.stringify({
      module: "./registry.ts",
      exportName: "createRegistry",
      hooks: [],
      publicEnv: [
        "QA_PRODUCT_USERS",
        "QA_PRODUCT_SENDER",
        "QA_TELEGRAM_PRODUCT_BOT_USERNAME",
        "QA_TELEGRAM_PRODUCT_NOTIFY_BOT_USERNAME",
      ],
    })
  );
  const manifest = readConsumerManifest(root);
  const env = {
    QA_PRODUCT_USERS: "qa-1@example.test=qa-1",
    QA_PRODUCT_SENDER: "noreply@example.test",
    QA_TELEGRAM_PRODUCT_BOT_USERNAME: "fixture_staging_bot",
    QA_TELEGRAM_PRODUCT_NOTIFY_BOT_USERNAME: "fixture_notify_bot",
    QA_WEB_URL: "https://public.example.test",
    QA_PRIVATE_TOKEN: "private-fixture-token",
    QA_CUSTOM_EMAIL: "private@example.test",
  };
  expect(privateEnvSecrets(env, manifest?.publicEnv)).toEqual([
    "private-fixture-token",
    "private@example.test",
  ]);
  expect(privateEnvSecrets(env)).toContain(env.QA_PRODUCT_USERS);
});
