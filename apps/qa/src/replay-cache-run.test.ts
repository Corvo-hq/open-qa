import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium } from "playwright";
import { expect, it, vi } from "vitest";
import {
  ModelJudge,
  ModelReviewer,
  replayCacheEntrySchema,
  replayCacheId,
  SecretRedactor,
  type AgentRuntime,
  type AgentEvent,
  type IndependentModelRequest,
} from "@corvo/qa-engine";
import { toolResultSchema, type JsonObject, type ReviewEvidence } from "@corvo/qa-engine/protocol";
import { PiRuntime } from "@corvo/qa-agents";
import { startTestbed } from "../testbed/server";
import { runCommand } from "./run-command";
import { FileReplayCache } from "./adapters/file-replay-cache";
import { loadReport } from "./report/load";
import { FileRunStore } from "./adapters/file-run-store";

// Ten full runs, two of them waiting out the 5 s replay timeout.
it("caches every expect step of a real local run without storing the fake secret", async () => {
  const secret = "fake-only-K59-password";
  vi.stubEnv("QA_TEST_PASSWORD", secret);
  // Never use a developer's model credentials; this runtime only calls loopback MCP.
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  vi.stubEnv("OPENAI_API_KEY", "fake-only-pi-key");
  vi.stubEnv("OPENAI_BASE_URL", "http://127.0.0.1:9/v1");
  const root = await mkdtemp(join(tmpdir(), "qa-cache-run-"));
  const site = await startTestbed();
  try {
    await writeFile(
      join(root, "config.yaml"),
      `projectId: fake-cache\ntimeZone: UTC\nheal:\n  runtime: pi\n  model: fake-cheap-model\ntargets:\n  local:\n    url: ${site.origin}/form.html\n    allow: [127.0.0.1]\n    systems:\n      secrets:\n        password: QA_TEST_PASSWORD\n`
    );
    // An isolated fixture, never the checkout's .qa/.env.local.
    await writeFile(join(root, ".env.local"), `QA_TEST_PASSWORD=${secret}\n`, { mode: 0o600 });
    await writeFile(
      join(root, "smoke.flow.yaml"),
      `key: cache.smoke\ntier: T1\nname: Cache smoke\nstory: Fill a local form\nrecord: []\nactors:\n  visitor:\n    views: [web]\nviews:\n  web:\n    surface: web\n    start: /form.html\nsteps:\n  - id: login\n    do: Sign in as Alice using {{secrets.password}}\n    judge: Signed-in summary names Alice and red\n    expect:\n      - web.visible:\n          text: Signed in as Alice (red)\n  - id: reload\n    do: Reload the page\n    expect:\n      - web.visible:\n          text: Signed out\n`
    );
    let healingOnly = false;
    let button = "Sign in";
    const runtime: AgentRuntime = {
      id: "scripted",
      async start({ mcp }) {
        let turn = 0,
          id = 0;
        async function* call(
          tool: string,
          args: JsonObject
        ): AsyncGenerator<AgentEvent, JsonObject> {
          const response = await fetch(mcp.url, {
            method: "POST",
            signal: AbortSignal.timeout(15000),
            headers: {
              authorization: `Bearer ${mcp.token}`,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: ++id,
              method: "tools/call",
              params: { name: tool, arguments: args },
            }),
          });
          expect(response.ok).toBe(true);
          const reply = (await response.json()) as {
            result: { content: { type: string; text?: string }[] };
          };
          const text = reply.result.content.find((item) => item.type === "text")?.text;
          const result = toolResultSchema.parse(JSON.parse(text!));
          expect(result.ok, text).toBe(true);
          yield { kind: "tool_call", id: String(id), tool, args, result };
          if (!result.ok) throw new Error("Local fixture tool failed");
          return result.data;
        }
        return {
          async *turn() {
            if (turn++ === 0) {
              const snapshot = yield* call("view_snapshot", { view: "web" });
              const ref = (label: string) => {
                const line = String(snapshot.text)
                  .split("\n")
                  .find((line) => line.includes(`"${label}"`));
                const ref = line?.match(/\[ref=([^\]]+)\]/)?.[1];
                if (!ref) throw new Error(`Missing local fixture target ${label}`);
                return ref;
              };
              if (!healingOnly) {
                yield* call("web_fill", { view: "web", ref: ref("Name"), value: "Alice" });
                yield* call("web_fill", {
                  view: "web",
                  ref: ref("Password"),
                  value: "{{secrets.password}}",
                });
              }
              yield* call("web_click", { view: "web", ref: ref(button) });
              yield* call("web_wait_for", { view: "web", text: "Signed in as Alice (red)" });
            } else {
              yield* call("web_reload", { view: "web" });
              yield* call("web_wait_for", { view: "web", text: "Signed out" });
            }
            if (healingOnly)
              yield { kind: "usage", inputTokens: 7, outputTokens: 2, costUsd: 0.0001 };
            yield { kind: "turn_end" as const, reason: "done" as const };
          },
          async close() {},
        };
      },
    };
    const judgeInputs: IndependentModelRequest[] = [];
    const judge = new ModelJudge({
      async complete(request) {
        judgeInputs.push(request);
        const serialized = JSON.stringify(request.input);
        expect(serialized).not.toContain(secret);
        expect(serialized).toContain("Signed in as Alice (red)");
        expect(request.input.evidence).toMatchObject({ incomplete: false });
        return {
          text: JSON.stringify({
            nonce: request.input.nonce,
            pass: true,
            confidence: 0.95,
            reason: "Observed Alice and red in the signed-in summary",
          }),
          source: "fake-local-model",
        };
      },
    });
    const reviewer = new ModelReviewer({
      async complete(request) {
        const { steps } = request.input.evidence as unknown as ReviewEvidence;
        return {
          text: JSON.stringify({
            nonce: request.input.nonce,
            confidence: 0.95,
            reason: "Verified local replay evidence",
            checks: steps.flatMap((step) =>
              ["do", "evidence", "wait", "scope", "other"].map((item) => ({
                actor: step.evidence.actor,
                step: step.evidence.step,
                item,
                status: "pass",
                reason: "Verified local replay evidence",
                eventSeqs: [],
                shots: [],
              }))
            ),
            findings: [],
          }),
          source: "fake-local-reviewer",
        };
      },
    });
    const lines: string[] = [];
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        { runtime, judge, reviewer, output: (line) => lines.push(line) }
      ),
      lines.join("\n")
    ).toBe(0);
    const files = await readdir(join(root, "cache"));
    expect(files).toHaveLength(2);
    const entries = await Promise.all(
      files.map(async (file) => {
        const text = await readFile(join(root, "cache", file), "utf8");
        const redactor = new SecretRedactor();
        redactor.add([secret]);
        expect(redactor.contains(text)).toBe(false);
        return replayCacheEntrySchema.parse(JSON.parse(text)[0]);
      })
    );
    entries.sort((a, b) => a.step.localeCompare(b.step));
    expect(entries.map((entry) => entry.step)).toEqual(["login", "reload"]);
    expect(entries[0].commands[1].args.value).toBe("{{secrets.password}}");
    // Snapshot actual stage-derived commands; omit layout coordinates, which vary by browser build.
    expect(
      entries.map(({ step, commands, postconditions }) => ({
        step,
        postconditions,
        commands: commands.map(({ target, ...command }) => ({
          ...command,
          ...(target?.layer === "semantic"
            ? {
                target: {
                  layer: target.layer,
                  role: target.role,
                  name: target.name?.replaceAll(site.origin, "<origin>"),
                  label: target.label,
                },
              }
            : { target }),
        })),
      }))
    ).toMatchSnapshot();
    const store = new FileRunStore(root);
    const [run] = await store.listRuns();
    expect(
      (await store.readEvents(run.run.id)).some(
        (event) =>
          event.kind === "action" && event.tool === "web_fill" && event.args.value === "***"
      )
    ).toBe(true);
    const coldRuntime: AgentRuntime = {
      id: "scripted",
      start: vi.fn<AgentRuntime["start"]>(async ({ actor, toolMode }) => {
        if (actor === "reviewer" && toolMode === "none")
          return {
            async *turn() {
              yield { kind: "turn_end" as const, reason: "done" as const };
            },
            async close() {},
          };
        throw new Error("Warm replay must not start an actor");
      }),
    };
    const warmLines: string[] = [];
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        { runtime: coldRuntime, judge, reviewer, output: (line) => warmLines.push(line) }
      ),
      warmLines.join("\n")
    ).toBe(0);
    expect(
      vi
        .mocked(coldRuntime.start)
        .mock.calls.every(
          ([options]) => options.actor === "reviewer" && options.toolMode === "none"
        )
    ).toBe(true);
    const runs = await store.listRuns();
    const allEvents = await Promise.all(runs.map((run) => store.readEvents(run.run.id)));
    expect(
      allEvents.some(
        (events) =>
          events.filter((event) => event.kind === "action" && event.by === "replay").length === 6
      )
    ).toBe(true);
    site.renameSignIn("Log in");
    button = "Log in";
    healingOnly = true;
    // Exercise config, credential resolution and runtime selection with an offline session.
    const piStart = vi
      .spyOn(PiRuntime.prototype, "start")
      .mockImplementation(runtime.start.bind(runtime));
    try {
      expect(
        await runCommand(
          root,
          { root, retries: 0 },
          { runtime: coldRuntime, judge, reviewer, output: () => {} }
        )
      ).toBe(0);
      expect(piStart).toHaveBeenCalledWith(
        expect.objectContaining({
          model: "fake-cheap-model",
          access: {
            mode: "env",
            env: { OPENAI_API_KEY: "fake-only-pi-key", OPENAI_BASE_URL: "http://127.0.0.1:9/v1" },
          },
        }),
        expect.any(AbortSignal)
      );
    } finally {
      piStart.mockRestore();
    }
    expect(judgeInputs).toHaveLength(3);
    expect(judgeInputs.map((input) => (input.input.evidence as JsonObject).method)).toEqual([
      "agent",
      "replay",
      "agent",
    ]);
    const cache = new FileReplayCache(root);
    const [pending] = await cache.pending();
    expect(pending).toMatchObject({
      version: 2,
      approval: "pending",
      healing: { sourceVersion: 1, mode: "review" },
    });
    expect((await cache.latest(pending.key))?.version).toBe(1);
    expect(pending.commands.map((command) => command.tool)).toEqual([
      "web_fill",
      "web_fill",
      "web_click",
      "web_wait_for",
    ]);
    expect(pending.commands[2].target).toMatchObject({ name: "Log in" });
    const healed = await loadReport(root, pending.runId);
    expect(healed.events).toContainEqual(
      expect.objectContaining({
        kind: "heal_result",
        cache: "pending",
        outcome: "passed",
        beforeShot: expect.any(String),
        shot: expect.any(String),
      })
    );
    expect(Object.keys(healed.healShots)).toHaveLength(2);
    expect(healed.events).toContainEqual(
      expect.objectContaining({ kind: "usage", costUsd: 0.0001 })
    );
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({
        offline: true,
        viewport: { width: 1440, height: 1100 },
      });
      await page.goto(pathToFileURL(join(root, "runs", pending.runId, "report.html")).href);
      const heal = page.locator("#heals");
      expect(await heal.innerText()).toContain(
        "Self-heal Passed · review · source v1 · cache pending v2"
      );
      expect(await heal.locator("img").count()).toBe(2);
      expect(
        await heal
          .locator("img")
          .evaluateAll((images) =>
            images.every((image) => image instanceof HTMLImageElement && image.naturalWidth > 0)
          )
      ).toBe(true);
      if (process.env.QA_HEAL_REPORT_SCREENSHOT)
        await page.screenshot({ path: process.env.QA_HEAL_REPORT_SCREENSHOT, fullPage: true });
    } finally {
      await browser.close();
    }
    expect(
      JSON.parse(await readFile(join(root, "runs", pending.runId, "run.json"), "utf8")).run.metadata
        .artifactScan
    ).toMatchObject({ status: "passed" });
    healingOnly = false;
    expect(
      await runCommand(root, { root, retries: 0 }, { runtime, judge, reviewer, output: () => {} })
    ).toBe(0);
    expect((await cache.history(pending.key)).map((entry) => entry.version)).toEqual([1, 2]);
    await cache.approve(replayCacheId(pending));
    expect(await cache.pending()).toEqual([]);
    expect((await cache.latest(pending.key))?.version).toBe(2);
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        { runtime: coldRuntime, judge, reviewer, output: () => {} }
      )
    ).toBe(0);
    expect(
      vi
        .mocked(coldRuntime.start)
        .mock.calls.every(
          ([options]) => options.actor === "reviewer" && options.toolMode === "none"
        )
    ).toBe(true);
    // Demo regression: a T2 healing agent restarts the login from the beginning.
    // Completed fills must not accumulate across versions or auto-promote a repair.
    const flowPath = join(root, "smoke.flow.yaml");
    await writeFile(flowPath, (await readFile(flowPath, "utf8")).replace("tier: T1", "tier: T2"));
    site.renameSignIn("Sign in");
    button = "Sign in";
    healingOnly = false;
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        { runtime: coldRuntime, healRuntime: runtime, judge, reviewer, output: () => {} }
      )
    ).toBe(0);
    const [restarted] = await cache.pending();
    expect(restarted).toMatchObject({
      version: 3,
      approval: "pending",
      healing: { sourceVersion: 2, mode: "review" },
    });
    expect(restarted.commands.map((command) => command.tool)).toEqual([
      "web_fill",
      "web_fill",
      "web_click",
      "web_wait_for",
    ]);
    expect((await cache.latest(restarted.key))?.version).toBe(2);
    const warningLines: string[] = [];
    for (let i = 0; i < 2; i++) {
      expect(
        await runCommand(
          root,
          { root, retries: 0 },
          { runtime, judge, reviewer, output: (line) => warningLines.push(line) }
        )
      ).toBe(0);
    }
    expect(
      warningLines.filter(
        (line) => line.includes("cache warning") && line.includes("pending review")
      )
    ).toHaveLength(2);
    expect((await cache.history(restarted.key)).map((entry) => entry.version)).toEqual([1, 2, 3]);
    await cache.reject(replayCacheId(restarted));
    site.renameSignIn("Log in");
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        { runtime: coldRuntime, judge, reviewer, output: () => {} }
      )
    ).toBe(0);
    expect((await cache.latest(restarted.key))?.version).toBe(2);
    expect(
      vi
        .mocked(coldRuntime.start)
        .mock.calls.every(
          ([options]) => options.actor === "reviewer" && options.toolMode === "none"
        )
    ).toBe(true);
    button = "Log in";
    expect(
      await runCommand(
        root,
        { root, retries: 0, replay: "off" },
        { runtime, judge, reviewer, output: () => {} }
      )
    ).toBe(0);
    expect(judgeInputs).toHaveLength(10);
    expect((judgeInputs.at(-1)!.input.evidence as JsonObject).method).toBe("agent");
    for (const file of files)
      expect(await readFile(join(root, "cache", file), "utf8")).not.toContain(secret);
  } finally {
    vi.unstubAllEnvs();
    await site.close();
    await rm(root, { recursive: true, force: true });
  }
}, 180_000);

// Exercise real browser capture, bounded transport, judge, terminal output and CLI exit together.
it.each(["passed", "failed", "inconclusive"] as const)(
  "caps a 21,000-character local page when the model returns %s",
  async (verdict) => {
    const root = await mkdtemp(join(tmpdir(), "qa-long-judge-"));
    const pageText =
      "Database timeout in payments. " +
      "x".repeat(10450) +
      " ERROR BANNER " +
      "x".repeat(10467) +
      " Affected service: payments.";
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "text/html; charset=utf-8");
      response.end(`<main>${pageText}</main>`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      await writeFile(
        join(root, "config.yaml"),
        `projectId: fake-long\ntimeZone: UTC\ntargets:\n  local:\n    url: ${url}\n    allow: [127.0.0.1]\n`
      );
      await writeFile(
        join(root, "long.flow.yaml"),
        `key: long.summary\nname: Long summary\nstory: Read a long page\nrecord: []\nactors:\n  visitor: { views: [web] }\nviews:\n  web: { surface: web, start: / }\nsteps:\n  - id: read\n    do: Read summary\n    judge: No error banner is present on the page\n`
      );
      const starts = vi.fn(async () => ({
        async *turn() {
          yield { kind: "turn_end" as const, reason: "done" as const };
        },
        async close() {},
      }));
      const complete = vi.fn(async (request: IndependentModelRequest) => {
        expect(request.input.evidence).toMatchObject({
          incomplete: false,
          views: [
            expect.objectContaining({
              text: expect.stringContaining("[...truncated...]"),
              truncated: true,
              unavailable: false,
            }),
          ],
        });
        const views = (request.input.evidence as JsonObject).views as JsonObject[];
        expect(request.input.condition).toBe("No error banner is present on the page");
        expect(views[0].text).not.toContain("ERROR BANNER");
        expect(views[0].text).toHaveLength(16000);
        expect(views[0].text).toMatch(/^Database timeout.*Affected service: payments\.$/s);
        return {
          source: "fake-long-model",
          text: JSON.stringify({
            nonce: request.input.nonce,
            pass: verdict === "passed",
            confidence: verdict === "inconclusive" ? 0 : 0.9,
            reason:
              verdict === "inconclusive"
                ? "Required detail is in omitted content"
                : "Observed retained summary",
          }),
        };
      });
      const lines: string[] = [];
      expect(
        await runCommand(
          root,
          { root },
          {
            runtime: { id: "scripted", start: starts },
            judge: new ModelJudge({ complete }),
            output: (line) => lines.push(line),
          }
        ),
        lines.join("\n")
      ).toBe(1);
      expect(complete).toHaveBeenCalledOnce();
      expect(starts).toHaveBeenCalledTimes(2); // Actor plus independent reviewer.
      expect(lines.join("\n")).toContain(
        `judge inconclusive · step read · confidence ${verdict === "inconclusive" ? 0 : 0.69} · source fake-long-model`
      );
      expect(lines.join("\n")).toContain("Judge evidence is truncated; confidence capped");
      expect(lines.join("\n")).toContain(
        verdict === "inconclusive"
          ? "Required detail is in omitted content"
          : "Observed retained summary"
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
      await rm(root, { recursive: true, force: true });
    }
  },
  60_000
);
