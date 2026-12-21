import { ordinaryVisualCases } from "./storage-rule-cases";
import sharp from "sharp";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { FakeClock, FakeStage } from "@corvo/qa-engine/testing";
import {
  replayManifestSchema,
  type JsonObject,
  type RunEvent,
  type VisualInput,
} from "@corvo/qa-engine/protocol";
import { ExpectEngine } from "./expect-engine";
import { PageViews } from "./page-views";
import { PageRecording } from "./page-recording";
import { pageConfigSchema } from "./page-policy";
import { ToolGateway } from "./tool-gateway";

const secret = "synthetic-private-session-1561";
const body = "synthetic-private-body-4321";
const token = "synthetic-private-header-9823";
const signedJwt = "eyJmaXh0dXJlIjoic2lnbmVkIn0.c3ludGhldGlj.c2lnbmF0dXJl";
const encryptedJwt = "eyJmaXh0dXJlIjoiZW5jcnlwdGVkIn0..aXY.Y2lwaGVydGV4dA.dGFn";

let origin: string;
let callback: string;
let dir: string;
let pages: PageViews;
let recording: PageRecording;
let stage: FakeStage;
let events: RunEvent[];
let signal: AbortSignal;
let gateway: ToolGateway;
let started: (() => void) | undefined;

const fixture = createServer((request, response) => {
  const path = new URL(request.url!, origin).pathname;
  if (path === "/hang") return started?.();
  if (path === "/session") {
    response.setHeader("set-cookie", `session=${secret}; Path=/`);
    response.statusCode = 204;
    return response.end();
  }
  if (path === "/authorize") {
    response.writeHead(302, { location: `${callback}/complete?token=${token}` });
    return response.end();
  }
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><html lang="en"><meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Fixture sign-in</title><style>body{font-family: sans-serif}#panel{padding:22px;background:#eee;color:#222}</style>
  <main id="panel"><h1>Sign in</h1><form><label for="email">Email</label><input id="email" type="email">
  <button type="button" onclick="document.querySelector('dialog').showModal()">Continue</button></form>
  <dialog aria-label="Confirm sign-in"><button autofocus onclick="this.closest('dialog').close()">Close</button></dialog></main></html>`);
});
function context(actionSignal = signal) {
  return {
    signal: actionSignal,
    emit: (event: Parameters<FakeStage["append"]>[0]) => {
      const appended = stage.append(event);
      events.push(appended);
      return appended;
    },
  };
}
beforeEach(async () => {
  await new Promise<void>((resolve) => fixture.listen(0, "127.0.0.1", resolve));
  const port = (fixture.address() as AddressInfo).port;
  origin = `http://127.0.0.1:${port}`;
  callback = `http://localhost:${port}`;
  dir = await mkdtemp(join(tmpdir(), "web-evidence-"));
  stage = new FakeStage();
  events = [];
  signal = new AbortController().signal;
  recording = new PageRecording(dir, new FakeClock(), []);
  pages = new PageViews(
    pageConfigSchema.parse({ target: "dev", allowedOrigins: [origin, callback], timeoutMs: 5000 }),
    dir,
    ["alice", "bob"],
    undefined,
    recording
  );
  gateway = new ToolGateway({
    clock: new FakeClock(),
    surfaces: [pages.surface],
    permissions: { alice: ["web_goto", "web_wait_for", "web_open_window"] },
  });
});
afterEach(async () => {
  started = undefined;
  await pages?.close();
  await recording?.close();
  await new Promise<void>((resolve) => {
    fixture.close(() => resolve());
    fixture.closeAllConnections();
  });
  await rm(dir, { force: true, recursive: true });
  await rm(`${dir}-export`, { force: true, recursive: true });
});
const step = (id: string) =>
  pages.drivers.setStep!({ actor: "alice", step: id, level: "semantic" }, context());
const open = (preset: "desktop" | "mobile" = "desktop") =>
  pages.open(
    {
      actor: "alice",
      view: "web",
      type: "page",
      url: origin,
      device: { preset, colorScheme: "dark", locale: "fr-CA" },
    },
    context()
  );
const call = (tool: string, args: JsonObject, actionSignal = signal) =>
  gateway.call(
    {
      actor: "alice",
      signal: actionSignal,
      emit: (event) => context().emit({ ...event, by: "agent", actor: "alice" }),
    },
    tool,
    { view: "web", ...args }
  );
const check = (condition: { type: string } & JsonObject, visual?: VisualInput, id = "check") =>
  new ExpectEngine({
    surfaces: [pages.surface],
    clock: new FakeClock(),
    redact: (value, options) => pages.redactEvidence(value, [], options),
  }).expect({ condition, visual, actor: "alice", view: "web", step: id }, context());

it.each(["desktop", "mobile"] as const)(
  "records actual %s settings in the replay manifest and checks the synthetic form",
  async (preset) => {
    const opened = await open(preset);
    expect(opened.browserSettings).toMatchObject({
      browser: "chromium",
      version: expect.any(String),
      preset,
      locale: "fr-CA",
      colorScheme: "dark",
      hasTouch: preset === "mobile",
      isMobile: preset === "mobile",
    });
    await recording.drivers.recordStart({ views: "all" }, context());
    await step("check");
    const page = pages.entry("web").page;
    expect(await page.evaluate(() => matchMedia("(prefers-color-scheme: dark)").matches)).toBe(
      true
    );
    expect(await page.evaluate(() => navigator.userAgent)).toBe(opened.browserSettings?.userAgent);
    await page.keyboard.press("Tab");
    expect(
      await page
        .getByRole("textbox", { name: "Email" })
        .evaluate((el) => el === document.activeElement)
    ).toBe(true);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    expect(await page.getByRole("dialog", { name: "Confirm sign-in" }).isVisible()).toBe(true);
    expect(
      await page
        .getByRole("button", { name: "Close" })
        .evaluate((el) => el === document.activeElement)
    ).toBe(true);
    await page.keyboard.press("Escape");
    expect(
      await page
        .getByRole("button", { name: "Continue" })
        .evaluate((el) => el === document.activeElement)
    ).toBe(true);
    expect(await check({ type: "web.a11y" })).toMatchObject({ passed: true });
    await page
      .locator("main")
      .evaluate((el) => el.insertAdjacentHTML("beforeend", '<button id="unnamed"></button>'));
    expect(await check({ type: "web.a11y" })).toMatchObject({
      passed: false,
      evidence: {
        engine: { name: "axe-core", version: "4.14.0" },
        violations: expect.arrayContaining([
          expect.objectContaining({
            rule: "button-name",
            nodes: expect.arrayContaining([expect.objectContaining({ target: ["#unnamed"] })]),
          }),
        ]),
      },
    });
    expect(
      await check({
        type: "web.a11y",
        exemptions: [
          { rule: "button-name", target: "#unnamed", reason: "Synthetic review fixture" },
        ],
      })
    ).toMatchObject({
      passed: true,
      evidence: { exemptions: [expect.objectContaining({ matched: 1 })] },
    });
    await recording.drivers.recordStop({ views: "all" }, context());
    const manifest = replayManifestSchema.parse(
      JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"))
    );
    expect(manifest).toMatchObject({
      schemaVersion: 2,
      views: [{ browserSettings: opened.browserSettings }],
    });
  },
  20_000
);

it("compares an explicitly approved baseline and writes a failing pixel diff with its audit", async () => {
  const opened = await open();
  await step("check");
  const key = {
    caseId: "fixture",
    caseRevision: "a".repeat(64),
    check: "form",
    environment: "dev",
    device: opened.browserSettings!,
  };
  await pages.entry("web").page.addStyleTag({
    content:
      "@keyframes spin {to {transform:rotate(360deg)}} #panel::before {content:' ';display:inline-block;width:10px;height:4px;background:red;animation:spin 1s infinite linear}",
  });
  await pages.entry("web").page.evaluate(() => {
    document
      .querySelector("form")!
      .animate([{ transform: "translateX(0)" }, { transform: "translateX(100px)" }], {
        duration: 1200,
        iterations: Infinity,
      });
    document.body.insertAdjacentHTML("beforeend", "<div>row</div>".repeat(3000));
  });
  const condition = { type: "web.visual", baseline: "form", mask: ["label"], maxDiffRatio: 0 };
  expect(
    await check({ ...condition, mask: ["label", "["] }, { attemptId: "invalid", key })
  ).toMatchObject({
    passed: false,
    reason: "Invalid visual mask selector at index 1: [",
    evidence: { artifactPaths: [expect.stringMatching(/\.json$/)] },
  });
  const first = await check(condition, { attemptId: "capture", key });
  expect(first).toMatchObject({ passed: false, reason: "Visual baseline is missing" });
  const paths = first.evidence.artifactPaths as string[];
  const png = await readFile(join(dir, paths.find((path) => path.endsWith("-actual.png"))!));
  const manifest = {
    schemaVersion: 1 as const,
    key,
    sha256: createHash("sha256").update(png).digest("hex"),
    version: 2,
    updatedBy: "fixture-maintainer",
    reason: "Review fixture capture",
    sourceAttempt: "capture",
  };
  const baseline = { manifest, png: png.toString("base64") };
  expect(await check(condition, { attemptId: "match", key, baseline })).toMatchObject({
    passed: true,
  });
  await pages
    .entry("web")
    .page.locator("#panel")
    .evaluate((el) => {
      el.style.background = "yellow";
    });
  const changed = await check(condition, { attemptId: "diff", key, baseline });
  expect(changed).toMatchObject({
    passed: false,
    reason: "Visual difference exceeds threshold",
    evidence: {
      baseline: { version: 2, sha256: manifest.sha256, updatedBy: manifest.updatedBy },
      threshold: 0,
      repositoryPath: expect.stringMatching(/^baselines\/web\/form\//),
    },
  });
  expect(changed.evidence.artifactPaths).toEqual([
    expect.stringMatching(/-actual\.png$/),
    expect.stringMatching(/-expected\.png$/),
    expect.stringMatching(/-diff\.png$/),
    expect.stringMatching(/\.json$/),
  ]);
}, 15_000);

it("keeps cart contents visible to web.visual while masking the decoded cookie token", async () => {
  const opened = await pages.open(
    {
      actor: "alice",
      view: "web",
      type: "page",
      url: origin,
      device: { preset: "desktop", colorScheme: "dark", locale: "fr-CA" },
      storageState: {
        cookies: [],
        origins: [
          {
            origin,
            localStorage: [
              {
                name: "initialCart",
                value: JSON.stringify({
                  items: [{ name: "Wireless keyboard", quantity: 1 }],
                  total: "NT$3,030.00",
                  locale: "en",
                  status: 200,
                }),
              },
              { name: "item", value: "Wireless keyboard" },
            ],
          },
        ],
      },
    },
    context()
  );
  const evidence = "Expected 1 item. Status 200 at /en/cart http://127.0.0.1/";
  expect(pages.redactEvidence(evidence)).toBe(evidence);
  await step("cart");
  const page = pages.entry("web").page;
  async function render(product: string, total: string) {
    await page.evaluate(
      ({ product, total }) => {
        localStorage.cart = JSON.stringify({ product, total });
        localStorage.queryCache = JSON.stringify({ queryKey: ["products"] });
        const token = "fake+cookie/credential==";
        document.cookie = "cartId=" + encodeURIComponent(JSON.stringify({ token, product, total }));
        document.body.style.cssText =
          "margin:0;background:white;color:red;font:20px/32px monospace";
        document.body.innerHTML = [product, total, token, "12 products in cart"]
          .map((s) => "<div>" + s + "</div>")
          .join("");
      },
      { product, total }
    );
  }
  await render("Wireless keyboard", "NT$3,030.00");
  const condition = { type: "web.visual", baseline: "cart", maxDiffRatio: 0 };
  const key = {
    caseId: "fixture",
    caseRevision: "a".repeat(64),
    check: "cart",
    environment: "dev",
    device: opened.browserSettings!,
  };
  const first = await check(condition, { attemptId: "before", key }, "cart");
  const paths = first.evidence.artifactPaths as string[];
  const png = await readFile(join(dir, paths.find((path) => path.endsWith("-actual.png"))!));
  for (const top of [0, 32, 64]) {
    const rgb = await sharp(png)
      .extract({ left: 0, top, width: 400, height: 32 })
      .removeAlpha()
      .raw()
      .toBuffer();
    const ink = rgb.some((r, i) => i % 3 === 0 && r > rgb[i + 1]!);
    expect(ink).toBe(top < 64);
  }
  const manifest = {
    schemaVersion: 1 as const,
    key,
    sha256: createHash("sha256").update(png).digest("hex"),
    version: 1,
    updatedBy: "fixture",
    reason: "cart baseline",
    sourceAttempt: "before",
  };
  const baseline = { manifest, png: png.toString("base64") };
  expect(await check(condition, { attemptId: "same", key, baseline }, "cart")).toMatchObject({
    passed: true,
  });
  await page
    .locator("body > div")
    .last()
    .evaluate((el) => {
      el.textContent = "99 products in cart";
    });
  expect(await check(condition, { attemptId: "quantity", key, baseline }, "cart")).toMatchObject({
    passed: false,
    reason: "Visual difference exceeds threshold",
  });
  await render("Wireless trackpad", "NT$9,999.99");
  expect(await check(condition, { attemptId: "changed", key, baseline }, "cart")).toMatchObject({
    passed: false,
    reason: "Visual difference exceeds threshold",
  });
});

it("flushes redacted network and operation evidence after a selector timeout and cancellation", async () => {
  await open();
  await step("login");
  const page = pages.entry("web").page;
  await page.evaluate(
    async ({ body, token, signedJwt, encryptedJwt }) => {
      await fetch(`/session?token=${token}`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body,
      });
      console.error("fixture console", document.cookie);
      console.error("fixture signed JWT", signedJwt);
      setTimeout(() => {
        throw new Error(`fixture exception ${encryptedJwt} ${document.cookie}`);
      });
    },
    { body, token, signedJwt, encryptedJwt }
  );
  expect(
    await check(
      { type: "web.network", method: "POST", path: "/session", status: 204 },
      undefined,
      "login"
    )
  ).toMatchObject({ passed: true, evidence: { matched: expect.any(Number) } });
  pages.entry("web").context.setDefaultTimeout(200);
  expect(await call("web_wait_for", { text: "Missing confirmation" })).toMatchObject({
    ok: false,
    error: { code: "timeout" },
  });
  expect(
    await check(
      { type: "web.trace", operation: "web_wait_for", outcome: "failed" },
      undefined,
      "login"
    )
  ).toMatchObject({
    passed: true,
    evidence: {
      matched: {
        error: "timeout",
        wait: { state: "visible", text: "Missing confirmation" },
        lastState: { closed: false, url: expect.any(String) },
      },
    },
  });
  await step("cancel");
  const waiting = new Promise<void>((resolve) => {
    started = resolve;
  });
  const controller = new AbortController();
  const navigation = call("web_goto", { url: `${origin}/hang` }, controller.signal);
  await waiting;
  controller.abort();
  expect(await navigation).toMatchObject({ ok: false, error: { code: "canceled" } });
  expect(pages.list()).toEqual([]);
  await pages.flushDiagnostics(context());
  const destination = `${dir}-export`;
  const transfer = await recording.drivers.flushArtifacts(
    { destination: { type: "directory", path: destination } },
    context()
  );
  const names = await readdir(join(destination, "evidence"));
  expect(transfer.artifacts.map(({ path }) => path)).toEqual(
    expect.arrayContaining(names.map((name) => `evidence/${name}`))
  );
  const json = (
    await Promise.all(names.map((name) => readFile(join(destination, "evidence", name), "utf8")))
  ).join("\n");
  for (const value of [secret, body, token, "trace.zip"]) expect(json).not.toContain(value);
  for (const segment of [signedJwt, encryptedJwt].flatMap((jwt) => jwt.split(".").filter(Boolean)))
    expect(json).not.toContain(segment);
  expect(json).toContain("fixture console");
  expect(json).toContain("fixture signed JWT [credentials omitted]");
  expect(json).toContain("fixture exception [credentials omitted]");
  expect(json).toContain('"method":"POST"');
  expect(json).toContain('"status":204');
  expect(json).toContain('"error":"canceled"');
  expect(events).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: "web_evidence", actor: "alice", view: "web", step: "login" }),
      expect.objectContaining({
        kind: "web_evidence",
        actor: "alice",
        view: "web",
        step: "cancel",
      }),
    ])
  );
}, 15_000);

it("reports dropped diagnostics after the first sixteen page openings, including reopens", async () => {
  for (let index = 0; index < 18; index++) {
    await open();
    await pages.drivers.closeView({ view: "web" }, context());
  }
  await pages.flushDiagnostics(context());
  const files = events.filter((event) => event.kind === "web_evidence");
  expect(files).toHaveLength(16);
  for (const { path } of files) {
    const diagnostic = JSON.parse(await readFile(join(dir, path), "utf8"));
    expect(diagnostic.retention).toMatchObject({ droppedViews: 2 });
  }
}, 30_000);

it("allows only explicitly scoped cross-origin windows and closes the child with its owner", async () => {
  await open();
  expect(await call("web_open_window", { newView: "unauthorized", url: callback })).toMatchObject({
    ok: false,
    error: { code: "url_forbidden" },
  });
  expect(await call("web_goto", { url: callback })).toMatchObject({ ok: true });
  expect(await call("web_open_window", { newView: "initial-origin", url: origin })).toMatchObject({
    ok: false,
    error: { code: "url_forbidden" },
  });
  expect(await call("web_open_window", { newView: "current-origin", url: callback })).toMatchObject(
    {
      ok: true,
    }
  );
  await pages.drivers.closeView({ view: "web" }, context());
  expect(pages.list()).toEqual([]);
  await pages.open(
    {
      actor: "alice",
      view: "web",
      type: "page",
      url: origin,
      popup: {
        allowedOrigins: [origin, callback],
        callbackOrigin: callback,
      },
    },
    context()
  );
  await step("authorize");
  expect(
    await call("web_open_window", { newView: "login", url: `${origin}/authorize` })
  ).toMatchObject({ ok: true });
  expect(
    await check({ type: "web.trace", operation: "web_callback" }, undefined, "authorize")
  ).toMatchObject({
    passed: true,
    evidence: { matched: { window: "login", lastState: { url: `${callback}/complete` } } },
  });
  expect(() => pages.entry("login", "bob")).toThrow("View is not available");
  await pages.drivers.closeView({ view: "web" }, context());
  expect(pages.list()).toEqual([]);
  await expect(
    pages.open(
      {
        actor: "alice",
        view: "blocked",
        type: "page",
        url: origin,
        storageState: {
          cookies: [],
          origins: [{ origin, indexedDB: [] }],
        },
      },
      context()
    )
  ).rejects.toMatchObject({ code: "unsupported_storage_state" });
}, 15_000);

it.each(ordinaryVisualCases)(
  "detects changed $name when both storage and rendered text change",
  async ({ name, original, changed }) => {
    const opened = await open();
    await step("ordinary");
    const page = pages.entry("web").page;
    const render = (value: string) =>
      page.evaluate(
        ({ name, value }) => {
          localStorage.setItem(name, value);
          document.body.textContent = value;
        },
        { name, value }
      );
    const condition = { type: "web.visual", baseline: "ordinary", maxDiffRatio: 0 };
    const key = {
      caseId: "fixture",
      caseRevision: "a".repeat(64),
      check: "ordinary",
      environment: "dev",
      device: opened.browserSettings!,
    };
    await render(original);
    const first = await check(condition, { attemptId: "capture", key }, "ordinary");
    const paths = first.evidence.artifactPaths as string[];
    const png = await readFile(join(dir, paths.find((path) => path.endsWith("-actual.png"))!));
    const baseline = {
      manifest: {
        schemaVersion: 1 as const,
        key,
        sha256: createHash("sha256").update(png).digest("hex"),
        version: 1,
        updatedBy: "fixture",
        reason: "ordinary page content",
        sourceAttempt: "capture",
      },
      png: png.toString("base64"),
    };
    expect(await check(condition, { attemptId: "same", key, baseline }, "ordinary")).toMatchObject({
      passed: true,
    });
    await render(changed);
    expect(
      await check(condition, { attemptId: "changed", key, baseline }, "ordinary")
    ).toMatchObject({ passed: false, reason: "Visual difference exceeds threshold" });
  }
);
