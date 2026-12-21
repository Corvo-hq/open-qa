// Browser check for Settings › Resources: desktop and 390 px phone in both themes, axe,
// overflow, no write controls, keyboard entry and Back, paging, and no resource value in the
// HTML, the DOM or the separate Flight response that client navigation reads.
// Run after `pnpm build`: node scripts/verify-resources.mjs [evidence-dir]
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { once } from "node:events";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";

const app = path.resolve(import.meta.dirname, "..");
const out = path.resolve(process.argv[2] ?? path.join(tmpdir(), "studio-resources-evidence"));
await mkdir(out, { recursive: true });
const root = await mkdtemp(path.join(tmpdir(), "studio-resources-"));
const home = path.join(root, "home");
const qa = path.join(root, "project");
const lockRoot = path.join(home, ".open-qa", "locks");
await mkdir(qa, { recursive: true });
const NOW = Date.now();
const SECRET = "SECRET_SENTINEL";
const pools = {
  "app-user": {
    "buyer-01": {
      email: "buyer01@example.test",
      password: `${SECRET}-pw-1`,
      otpSecret: `${SECRET}-otp`,
    },
    "buyer-02": { email: "buyer02@example.test", password: `${SECRET}-pw-2` },
    "buyer-03": { email: "buyer03@example.test", password: `${SECRET}-pw-3` },
    "seller-01": { email: "seller01@example.test", token: `${SECRET}-token-1` },
    "seller-02": { email: "seller02@example.test", token: `${SECRET}-token-2` },
  },
  "email-inbox": {
    "inbox-main": { address: "qa-inbox@example.test", refreshToken: `${SECRET}-refresh` },
  },
};
const named = { "admin-console": { username: "admin", password: `${SECRET}-admin` } };
await writeFile(
  path.join(qa, "config.yaml"),
  "projectId: resources\ntimeZone: Asia/Taipei\ndefaults:\n  budget: {usd: 2}\nbudgets:\n  T1: {usd: 0.5}\n"
);
await writeFile(
  path.join(qa, ".env.local"),
  `QA_RESOURCES='${JSON.stringify(named)}'\nQA_RESOURCE_POOLS='${JSON.stringify(pools)}'\n`,
  { mode: 0o600 }
);
const sha = (value) => createHash("sha256").update(value).digest("hex");
async function lock(resource, owner) {
  const directory = path.join(lockRoot, "leases", `name-${sha(resource)}`);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, "0f4c1b5e-8a7d-4f8e-9a51-6b0f0000000" + resource.length),
    JSON.stringify({ hostname: hostname(), resource, ...owner })
  );
}
async function run(id, { startedAt, verdict, flow, requested, leases = [], usage }) {
  const directory = path.join(qa, "runs", id);
  await mkdir(directory, { recursive: true });
  const events = [{ t: 0, kind: "run_phase", phase: "leasing", by: "conductor" }];
  if (requested)
    events.push({ t: 20, kind: "lease_requested", resources: requested, by: "conductor" });
  if (leases.length)
    events.push({
      t: 40,
      kind: "lease_acquired",
      leaseId: `lease-${id}`,
      resources: leases,
      by: "conductor",
    });
  const data = events
    .map((event, index) => JSON.stringify({ seq: index + 1, ...event }) + "\n")
    .join("");
  await writeFile(path.join(directory, "events.ndjson"), data);
  await writeFile(
    path.join(directory, "run.json"),
    JSON.stringify({
      run: { id, flow, startedAt },
      eventIndex: {
        bytes: Buffer.byteLength(data),
        count: events.length,
        lastSeq: events.length,
        lastT: events.at(-1).t,
      },
      ...(verdict && {
        result: { verdict, finishedAt: startedAt + 60_000, ...(usage && { usage }) },
      }),
    })
  );
}
const minute = 60_000;
const usage = (costUsd) => ({
  inputTokens: 1200,
  outputTokens: 300,
  actions: 14,
  minutes: 2.5,
  ...(costUsd !== undefined && { costUsd }),
});
const lease = (actor, kind, resource) => ({ actor, kind, resource });
await run("checkout-live", {
  startedAt: NOW - 6 * minute,
  flow: "Checkout with saved card",
  leases: [lease("buyer", "app-user", "buyer-01"), lease("seller", "app-user", "seller-01")],
});
await run("refund-crashed", {
  startedAt: NOW - 50 * minute,
  flow: "Refund a partial order",
  leases: [lease("buyer", "app-user", "buyer-02")],
});
await run("invite-old", {
  startedAt: NOW - 180 * minute,
  flow: "Invite a teammate",
  verdict: "failed",
  leases: [lease("seller", "app-user", "seller-02")],
  usage: usage(0.41),
});
await run("invite-older", {
  startedAt: NOW - 400 * minute,
  flow: "Invite a teammate",
  verdict: "error",
  leases: [lease("seller", "app-user", "seller-02")],
  usage: usage(0.38),
});
await run("invite-first", {
  startedAt: NOW - 2 * 1440 * minute,
  flow: "Invite a teammate",
  verdict: "passed",
  leases: [lease("seller", "app-user", "seller-02")],
  usage: usage(0.29),
});
await run("signup-passed", {
  startedAt: NOW - 1440 * minute,
  flow: "Sign up with email code",
  verdict: "passed",
  leases: [lease("reader", "email-inbox", "inbox-main"), lease("buyer", "app-user", "buyer-03")],
  usage: usage(),
});
await run("admin-audit", {
  startedAt: NOW - 3 * 1440 * minute,
  flow: "Audit admin settings",
  verdict: "passed",
  leases: [lease("admin", "named", "admin-console")],
  usage: usage(0.12),
});
await run("search-waiting", {
  startedAt: NOW - 2 * minute,
  flow: `Search the catalog ${SECRET}-pw-3`,
  requested: [
    { actor: "shopper", kind: "app-user", count: 3, step: "sign_in" },
    { actor: "$flow", kind: "named", count: 1, resource: "admin-console" },
  ],
});
// An ID that equals a secret must not become a link, and a log from an older CLI has no request.
await run(`${SECRET}-pw-2`, { startedAt: NOW - 3 * minute, flow: "Export an invoice" });
await writeFile(
  path.join(qa, "doctor-summary.json"),
  JSON.stringify({
    schemaVersion: 1,
    source: "local-cli",
    projectId: "resources",
    target: "local",
    capturedAt: new Date(NOW - 30 * minute).toISOString(),
    timeZone: "Asia/Taipei",
    presence: [],
    checks: [
      {
        id: "accounts",
        status: "passed",
        checkedAt: new Date(NOW - 30 * minute).toISOString(),
      },
    ],
    supported: {
      runtimes: ["claude-code", "codex"],
      modelAccess: "login",
      stage: "local-host",
      views: ["web", "telegram", "discord", "email"],
      recording: ["rrweb"],
      desktop: false,
    },
  })
);
await lock("buyer-01", {
  pid: process.pid,
  startedAt: NOW - 6 * minute + 40,
  runId: "checkout-live",
  expiresAt: NOW + 54 * minute,
});
await lock("seller-01", {
  pid: process.pid,
  startedAt: NOW - 6 * minute + 40,
  runId: "checkout-live",
  expiresAt: NOW + 54 * minute,
});
// A process that no longer exists, and a lease past its expiry.
await lock("buyer-02", {
  pid: 2 ** 22 + 17,
  startedAt: NOW - 50 * minute,
  runId: "refund-crashed",
  expiresAt: NOW + 10 * minute,
});
await lock("seller-02", {
  pid: process.pid,
  startedAt: NOW - 180 * minute,
  runId: "invite-old",
  expiresAt: NOW - 120 * minute,
});

const report = { checks: [], captures: [] };
function check(name, value) {
  assert.ok(value, name);
  report.checks.push(name);
}
const child = spawn(
  process.execPath,
  [path.join(app, "scripts/launch.mjs"), "--root", qa, "--no-open"],
  {
    cwd: app,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, HOME: home, QA_DATABASE_URL: "" },
  }
);
let browser;
try {
  const bootstrap = await new Promise((resolve, reject) => {
    let output = "",
      errors = "";
    const timer = setTimeout(() => reject(Error("Launcher timeout")), 35000);
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/http:\/\/127\.0\.0\.1:\d+\/session#[a-f0-9]+/);
      if (match) {
        clearTimeout(timer);
        resolve(match[0]);
      }
    });
    child.once("exit", () => {
      clearTimeout(timer);
      reject(Error(errors || "Launcher exited"));
    });
  });
  const origin = new URL(bootstrap).origin;
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    locale: "en-US",
    timezoneId: "Asia/Taipei",
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(bootstrap);
  await page.waitForURL("**/projects/resources/runs");
  async function capture(name) {
    check(
      `${name} no overflow`,
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)
    );
    check(`${name} no resource values in DOM`, !(await page.content()).includes(SECRET));
    check(
      `${name} no write controls`,
      (await page.getByRole("button", { name: /release|revoke|recover|force|unlock/i }).count()) ===
        0
    );
    const result = await new AxeBuilder({ page }).analyze();
    assert.deepEqual(
      result.violations
        .filter((item) => ["serious", "critical"].includes(item.impact))
        .map((item) => ({ id: item.id, targets: item.nodes.map((node) => node.target) })),
      [],
      `${name} axe`
    );
    report.checks.push(`${name} axe`);
    await page.screenshot({
      path: path.join(out, `${name}.png`),
      fullPage: true,
      animations: "disabled",
    });
    report.captures.push(`${name}.png`);
  }
  for (const theme of ["light", "dark"])
    for (const width of [1280, 390]) {
      await context.addCookies([{ name: "cv-theme", value: theme, url: origin }]);
      await page.setViewportSize({ width, height: 900 });
      const response = await page.goto(`${origin}/projects/resources/settings/resources`);
      check(`${theme} ${width} authorized GET`, response?.ok());
      check(
        `${theme} ${width} no resource values in the HTML response`,
        !(await response.text()).includes(SECRET)
      );
      await page.getByRole("heading", { level: 1, name: "Resources" }).waitFor();
      await page.evaluate(() => document.fonts.ready);
      const scope = page.getByRole("table").first();
      check(`${theme} ${width} pool visible`, await scope.isVisible());
      check(
        `${theme} ${width} leased`,
        await page
          .getByText("Leased", { exact: true })
          .filter({ visible: true })
          .first()
          .isVisible()
      );
      check(
        `${theme} ${width} holder exited`,
        await page
          .getByText("Holder exited", { exact: true })
          .filter({ visible: true })
          .first()
          .isVisible()
      );
      check(
        `${theme} ${width} expired`,
        await page
          .getByText("Expired", { exact: true })
          .filter({ visible: true })
          .first()
          .isVisible()
      );
      check(
        `${theme} ${width} failure streak`,
        await page.getByText("2 failed in a row").filter({ visible: true }).first().isVisible()
      );
      check(
        `${theme} ${width} waiting run`,
        await page.getByRole("heading", { name: "Waiting for resources" }).isVisible()
      );
      const holder = page
        .getByRole("list", { name: "Runs that may be in the way", exact: true })
        .getByRole("link", { name: "checkout-live" });
      check(
        `${theme} ${width} waiting run links to a holder that may be in the way`,
        (await holder.getAttribute("href")) === "/projects/resources/runs/checkout-live"
      );
      check(
        `${theme} ${width} older waiting run`,
        (await page.getByText("What it needs was not recorded").count()) === 1
      );
      check(
        `${theme} ${width} pool check`,
        await page.getByText("Account pool check: passed").isVisible()
      );
      check(
        `${theme} ${width} limit not set`,
        (await page.getByText("Not set", { exact: true }).count()) === 1
      );
      await capture(`resources-${width}-${theme}`);
    }
  // Client navigation reads a separate Flight response, which must be as clean as the HTML.
  const resourcesUrl = `${origin}/projects/resources/settings/resources`;
  const flight = await page.evaluate(async (url) => {
    const response = await fetch(url, { headers: { RSC: "1" } });
    return { type: response.headers.get("content-type"), body: await response.text() };
  }, resourcesUrl);
  check("Flight response type", flight.type?.startsWith("text/x-component"));
  check("Flight response has the resources", flight.body.includes("buyer-01"));
  check("Flight response has no resource values", !flight.body.includes(SECRET));
  // From Settings by keyboard alone, then Back. A navigated page drops its response bodies,
  // so read them on the way through.
  const navigations = [];
  await page.route("**/settings/resources*", async (route) => {
    const response = await route.fetch();
    const body = await response.text();
    if (response.headers()["content-type"]?.startsWith("text/x-component")) navigations.push(body);
    await route.fulfill({ response, body });
  });
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/projects/resources/settings/config`);
    const link = page
      .getByRole("navigation", { name: "Settings pages" })
      .getByRole("link", { name: "Resources" });
    await link.waitFor();
    let reached = false;
    for (let press = 0; press < 60 && !reached; press++) {
      await page.keyboard.press("Tab");
      reached = await link.evaluate((element) => element === document.activeElement);
    }
    check(`${width} Tab reaches Resources`, reached);
    const seen = navigations.length;
    await page.keyboard.press("Enter");
    await page.waitForURL("**/settings/resources");
    await page.getByText("Local pools", { exact: true }).waitFor();
    check(
      `${width} navigation reads the resources over Flight`,
      navigations.slice(seen).some((body) => body.includes("buyer-01"))
    );
    await page.goBack();
    await page.waitForURL("**/settings/config");
    await link.waitFor();
    report.checks.push(`${width} Enter opens Resources and Back returns to Settings`);
  }
  check(
    "no resource values in any navigation response",
    navigations.length > 0 && navigations.every((body) => !body.includes(SECRET))
  );
  await page.unroute("**/settings/resources*");
  await page.goto(resourcesUrl);
  await page
    .getByRole("table")
    .first()
    .getByRole("link", { name: "checkout-live" })
    .first()
    .click();
  await page.waitForURL("**/runs/checkout-live");
  report.checks.push("a holder opens its run");
  // A large pool shows one page of rows at a time.
  const many = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [
      `load-${String(index).padStart(2, "0")}`,
      { password: `${SECRET}-load-${index}` },
    ])
  );
  await writeFile(
    path.join(qa, ".env.local"),
    `QA_RESOURCE_POOLS='${JSON.stringify({ load: many })}'\n`
  );
  await page.setViewportSize({ width: 390, height: 900 });
  await page.goto(resourcesUrl);
  await page.getByText("1 to 25 of 60").waitFor();
  const rows = page.getByRole("rowheader");
  check("first page of a large pool", (await rows.count()) === 25);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByText("26 to 50 of 60").waitFor();
  check("second page of a large pool", (await rows.first().innerText()) === "load-25");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByText("51 to 60 of 60").waitFor();
  check("last page of a large pool", (await rows.count()) === 10);
  check("no page after the last", await page.getByRole("button", { name: "Next" }).isDisabled());
  check("no client runtime errors", errors.length === 0);
  await writeFile(path.join(out, "verification.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(`${report.checks.length} checks; ${report.captures.length} screenshots in ${out}`);
} finally {
  await browser?.close();
  if (child.exitCode === null && !child.signalCode) {
    child.kill("SIGINT");
    await once(child, "exit");
  }
  await rm(root, { recursive: true, force: true });
}
