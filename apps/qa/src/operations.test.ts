import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createClient } from "@libsql/client/http";
import { setupCommand } from "./setup-command";
import { doctorCommand } from "./doctor-command";
import { openCommand } from "./open-command";
import { FileRunStore } from "./adapters/file-run-store";
import { probeLeaseLock } from "./adapters/lease-transaction";

vi.mock("@libsql/client/http", () => ({ createClient: vi.fn() }));

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it("probes descriptor locking with a compatible flock utility", async () => {
  await expect(probeLeaseLock()).resolves.toBeUndefined();
});
it("doctor rejects a flock implementation that reports a version but lacks transaction flags", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "flock"),
    '#!/bin/sh\nprintf "%s\\n" "$@" > "$0.args"\nif [ "$1" = "--version" ]; then exit 0; fi\nexit 64\n',
    { mode: 0o700 }
  );
  vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
  await writeFile(join(root, ".env.local"), "QA_RESOURCES='{}'", { mode: 0o600 });
  await writeFile(
    join(root, "config.yaml"),
    "targets: { local: { url: 'http://localhost:3000', allow: [localhost] } }"
  );
  const lines: string[] = [];
  expect(
    await doctorCommand(
      { root },
      {
        command: async () => {},
        login: async () => {},
        fetch: async () => new Response("ok"),
        output: (line) => lines.push(line),
      }
    )
  ).toBe(2);
  expect(lines.join("\n")).toContain("FAIL Lease file locking:");
  expect(lines.join("\n")).toContain("1 failed check(s)");
  expect((await readFile(join(root, "flock.args"), "utf8")).trim().split("\n")).toEqual([
    "-x",
    "-E",
    "75",
    "-w",
    "0.001",
    "3",
  ]);
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-operations-"));
  roots.push(root);
  return root;
}
it("doctor reports independent login, browser and target failures with remedies", async () => {
  const root = await fixture();
  const lines: string[] = [];
  await setupCommand(
    { root },
    async () => {},
    () => {}
  );
  await writeFile(
    join(root, "config.yaml"),
    "targets: { local: { url: 'http://localhost:3000', allow: [localhost] } }"
  );
  const code = await doctorCommand(
    { root },
    {
      command: async (command) => {
        if (command !== "claude") throw new Error("private-output");
      },
      leaseLock: async () => {},
      login: async () => {
        throw new Error("private-token");
      },
      fetch: vi.fn(async () => {
        throw new Error("private-network-response");
      }),
      output: (line) => lines.push(line),
    }
  );
  expect(code).toBe(2);
  expect(lines.join("\n")).toMatch(/FAIL Claude Code subscription login: Run claude/);
  expect(lines.join("\n")).toMatch(/FAIL Chromium: Run open-qa setup/);
  expect(lines.join("\n")).toMatch(/FAIL Target: Check .*config.yaml/);
  expect(lines.join("\n")).not.toContain("private-");
});
it("doctor reuses Gmail refresh, verifies Access and reads Telegram and LiteLLM without inference", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "config.yaml"),
    "targets: { staging: { url: 'https://staging.example.test', allow: [staging.example.test], access: cloudflare } }"
  );
  await writeFile(
    join(root, ".env.local"),
    "QA_RESOURCES='{}'\nQA_CF_ACCESS_CLIENT_ID=fake-id\nQA_CF_ACCESS_CLIENT_SECRET=fake-secret\nQA_GMAIL_CLIENT_ID=fake-id\nQA_GMAIL_CLIENT_SECRET=fake-secret\nQA_GMAIL_REFRESH_TOKEN=fake-refresh\nQA_TELEGRAM_BOT_1_TOKEN=fake-bot\nQA_LITELLM_BASE_URL=https://llm.example.test/v1\nQA_LITELLM_API_KEY=fake-key\n",
    { mode: 0o600 }
  );
  const request = vi.fn<typeof fetch>(async (url, init) => {
    expect(init?.redirect).toBe("manual");
    if (String(url).includes("oauth2")) return Response.json({ access_token: "fake-access-token" });
    if (String(url).includes("telegram")) return Response.json({ ok: true });
    if (String(url).includes("staging") && !init?.headers)
      return new Response(null, { status: 302 });
    return new Response("ok");
  });
  expect(
    await doctorCommand(
      { root, target: "staging" },
      {
        command: async () => {},
        leaseLock: async () => {},
        login: async () => {},
        fetch: request,
        output: () => {},
      }
    )
  ).toBe(0);
  const urls = request.mock.calls.map(([url]) => String(url));
  expect(urls).toContain("https://llm.example.test/model/info");
  expect(urls.every((url) => !/completions|sendMessage|send-verification-otp/.test(url))).toBe(
    true
  );
});
it("opens the run directory until report.html exists and rejects traversal", async () => {
  const root = await fixture();
  const command = vi.fn(async (_command: string, _args: string[]) => {});
  await new FileRunStore(root).createRun({ id: "run1", flow: "smoke", startedAt: Date.now() });
  const lines: string[] = [];
  await openCommand("run1", { root }, command, (line) => lines.push(line));
  expect(command.mock.calls[0][1]).toEqual([join(root, "runs/run1")]);
  expect(lines[0]).toContain("Report not generated yet");
  await writeFile(join(root, "runs/run1/report.html"), "<h1>Report</h1>");
  await new FileRunStore(root).recordArtifactScan("run1", passedScan);
  await openCommand("run1", { root }, command, () => {});
  expect(command.mock.calls[1][1]).toEqual([join(root, "runs/run1/report.html")]);
  await expect(openCommand("../secret", { root }, command)).rejects.toThrow();
  await expect(openCommand("missing", { root }, command)).rejects.toThrow("Run not found: missing");
  expect(command.mock.calls).toHaveLength(2);
});

const passedScan = { status: "passed" as const, files: {}, findings: [] };

it.each([
  ["no recorded scan", undefined],
  ["an unknown scan status", { status: "pending", files: {}, findings: [] }],
  ["a malformed scan", { status: "passed" }],
])("refuses to open report.html with %s", async (_name, scan) => {
  const root = await fixture();
  const command = vi.fn(async (_command: string, _args: string[]) => {});
  await new FileRunStore(root).createRun({ id: "run1", flow: "smoke", startedAt: Date.now() });
  if (scan) {
    const file = join(root, "runs/run1/run.json");
    const stored = JSON.parse(await readFile(file, "utf8"));
    stored.run.metadata = { ...stored.run.metadata, artifactScan: scan };
    await writeFile(file, JSON.stringify(stored));
  }
  await writeFile(join(root, "runs/run1/report.html"), "<h1>Report</h1>");
  const lines: string[] = [];
  await expect(openCommand("run1", { root }, command, (line) => lines.push(line))).rejects.toThrow(
    `Report opening blocked: artifact scan did not pass; inspect the run directory locally: ${join(root, "runs/run1")}`
  );
  expect(command).not.toHaveBeenCalled();
  expect(lines).toEqual([]);
});

it("keeps the secret-leak message when the scan found a leak", async () => {
  const root = await fixture();
  const command = vi.fn(async (_command: string, _args: string[]) => {});
  const store = new FileRunStore(root);
  await store.createRun({ id: "run1", flow: "smoke", startedAt: Date.now() });
  await store.recordArtifactScan("run1", {
    status: "secret-leak",
    files: {},
    findings: [{ file: "report.html", reason: "known-secret" }],
  });
  await expect(openCommand("run1", { root }, command, () => {})).rejects.toThrow(
    "Report opening blocked: secret-leak; inspect the run locally and rerun after fixing the leak"
  );
  expect(command).not.toHaveBeenCalled();
});

it.each(["permissions", "schema", "target"] as const)(
  "doctor exposes actionable %s configuration failures",
  async (problem) => {
    const root = await fixture();
    await writeFile(join(root, ".env.local"), "QA_RESOURCES='{}'", {
      mode: problem === "permissions" ? 0o644 : 0o600,
    });
    await writeFile(
      join(root, "config.yaml"),
      `targets: { local: { url: 'http://localhost:3000', allow: [localhost]${problem === "schema" ? ", unexpected: true" : ""} } }`
    );
    const lines: string[] = [];
    expect(
      await doctorCommand(
        { root, target: problem === "target" ? "missing" : "local" },
        {
          command: async () => {},
          leaseLock: async () => {},
          login: async () => {},
          fetch: async () => new Response("ok"),
          output: (line) => lines.push(line),
        }
      )
    ).toBe(2);
    expect(lines.join("\n")).toContain(
      problem === "permissions"
        ? "QA credentials must be private; run chmod 600"
        : problem === "schema"
          ? 'Unrecognized key: "unexpected"'
          : "Unknown target missing; available targets: local"
    );
    expect(lines.join("\n")).toContain("1 failed check(s)");
  }
);
it("doctor reports a rejected Cloudflare token once, without revealing provider details", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "config.yaml"),
    "targets: { local: { url: 'https://example.test', allow: [example.test], access: cloudflare } }"
  );
  await writeFile(
    join(root, ".env.local"),
    "QA_RESOURCES='{}'\nQA_CF_ACCESS_CLIENT_ID=fake-id\nQA_CF_ACCESS_CLIENT_SECRET=fake-secret",
    { mode: 0o600 }
  );
  const lines: string[] = [];
  const request = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.headers) throw new Error("private-token-in-provider-error");
    return new Response(null, { status: 302 });
  });
  expect(
    await doctorCommand(
      { root },
      {
        command: async () => {},
        leaseLock: async () => {},
        login: async () => {},
        fetch: request,
        output: (line) => lines.push(line),
      }
    )
  ).toBe(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(lines.join("\n")).toContain("FAIL Cloudflare Access:");
  expect(lines.join("\n")).toContain("1 failed check(s)");
  expect(lines.join("\n")).not.toMatch(/private-token|fake-secret|PASS Target|FAIL Target/);
});

it("doctor does not open a DB connection for an unconfigured target", async () => {
  const root = await fixture();
  await writeFile(
    join(root, "config.yaml"),
    "targets: { local: { url: 'http://localhost:3000', allow: [localhost] } }"
  );
  await writeFile(join(root, ".env.local"), "QA_RESOURCES='{}'", { mode: 0o600 });
  expect(
    await doctorCommand(
      { root },
      {
        command: async () => {},
        login: async () => {},
        leaseLock: async () => {},
        fetch: async () => new Response("ok"),
        output: () => {},
      }
    )
  ).toBe(0);
  expect(createClient).not.toHaveBeenCalled();
});
it.each(["ok", "missing", "invalid", "rejected", "prod"])(
  "doctor probes the selected DB with a readonly SELECT and fixed diagnostics: %s",
  async (scenario) => {
    const root = await fixture();
    const db = { url: "libsql://fake-db.test", token: "fake-db-token" };
    await writeFile(
      join(root, "config.yaml"),
      `targets: { staging: { url: 'https://example.test', allow: [example.test], systems: { db: qa-staging-db-readonly }${scenario === "prod" ? ", prodSafeOnly: true" : ""} } }`
    );
    await writeFile(
      join(root, ".env.local"),
      `QA_RESOURCES='${JSON.stringify(scenario === "missing" ? {} : { "qa-staging-db-readonly": scenario === "invalid" ? { ...db, url: "file:///private-db" } : db })}'`,
      { mode: 0o600 }
    );
    const batch = vi.fn(async () => {
      if (scenario === "rejected")
        throw new Error("fake-db-token libsql://fake-db.test private-provider-error");
      return [];
    });
    const close = vi.fn();
    vi.mocked(createClient).mockReturnValue({ batch, close } as unknown as ReturnType<
      typeof createClient
    >);
    const lines: string[] = [];
    const request = vi.fn<typeof fetch>(async () => new Response("ok"));
    expect(
      await doctorCommand(
        { root, target: "staging" },
        {
          command: async () => {},
          login: async () => {},
          leaseLock: async () => {},
          fetch: request,
          output: (line) => lines.push(line),
        }
      )
    ).toBe(scenario === "ok" ? 0 : 2);
    if (scenario === "ok" || scenario === "rejected") {
      expect(batch).toHaveBeenCalledExactlyOnceWith(["SELECT 1"], "read");
      expect(close).toHaveBeenCalledTimes(1);
      const config = vi.mocked(createClient).mock.calls[0][0];
      expect(config).toMatchObject({ url: db.url, authToken: db.token });
      await config.fetch!("https://fake-db.test");
      expect(request.mock.calls.at(-1)?.[1]?.signal).toBeInstanceOf(AbortSignal);
    } else expect(createClient).not.toHaveBeenCalled();
    expect(lines.join("\n")).toContain(
      scenario === "ok"
        ? "PASS Target DB (read-only)"
        : "FAIL Target DB (read-only): Check target.systems.db and the readonly DB resource in QA_RESOURCES; verify connectivity and token validity."
    );
    expect(lines.join("\n")).not.toMatch(/fake-db|private-provider|private-db/);
    if (scenario !== "ok") expect(lines.join("\n")).toContain("1 failed check(s)");
  }
);

it("doctor diagnoses a broken registry independently of a valid account pool", async () => {
  const root = await fixture();
  await writeFile(join(root, ".env.local"), "QA_RESOURCES='{}'", { mode: 0o600 });
  await writeFile(
    join(root, "config.yaml"),
    "projectId: registry-test\ntimeZone: UTC\ntargets: { local: { url: 'http://localhost:3000', allow: [localhost] } }"
  );
  await mkdir(join(root, "hooks"));
  await writeFile(join(root, "hooks/registry.json"), "private-invalid-json");
  const lines: string[] = [];
  expect(
    await doctorCommand(
      { root, save: true },
      {
        command: async () => {},
        login: async () => {},
        leaseLock: async () => {},
        fetch: async () => new Response("ok"),
        output: (line) => lines.push(line),
      }
    )
  ).toBe(2);
  expect(lines).toContain("PASS Local account pool");
  expect(lines.join("\n")).toContain("FAIL Consumer hook registry: Check hooks/registry.json");
  expect(lines.join("\n")).not.toContain("private-invalid-json");
  expect(lines.join("\n")).toContain("1 failed check(s)");
  const summary = JSON.parse(await readFile(join(root, "doctor-summary.json"), "utf8"));
  expect(summary.checks).toContainEqual(
    expect.objectContaining({ id: "registry", status: "failed" })
  );
});
