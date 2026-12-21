// Shared harness pieces: scenarios, lanes, variants, DB reset and login.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BENCHMARK = join(ROOT, ".cache/benchmark");
export const RESULTS = join(ROOT, "results");
export const VARIANTS = ["original", "mutant", "benign"];
const APP_DIGIT = { bookstack: 1, invoiceninja: 2 };

export function loadConfig() {
  return parse(readFileSync(join(ROOT, "scenarios.yaml"), "utf8"));
}

export function scenario(id) {
  const config = loadConfig();
  const entry = config.scenarios.find((s) => s.id === id);
  if (!entry) throw new Error(`Unknown scenario ${id}`);
  const [app, name] = id.split("/");
  const file = join(BENCHMARK, app, "test_cases", `${name}.yaml`);
  const requirement = parse(readFileSync(file, "utf8"));
  return { ...entry, app, name, file, appConfig: config.apps[app], requirement };
}

/** One isolated copy of an app: its own containers, proxy, variant state and sign-in. */
export function lane(app, n) {
  const a = APP_DIGIT[app];
  const dir = join(RESULTS, ".lanes", `${app}-${n}`);
  mkdirSync(dir, { recursive: true });
  return {
    app,
    n,
    project: `wtp-${app}-${n}`,
    proxyPort: Number(`8${a}0${n}`),
    url: `http://localhost:8${a}0${n}`,
    upstream: `http://127.0.0.1:18${a}0${n}`,
    state: join(dir, "variant.json"),
    auth: join(dir, "auth.json"),
    cdpPort: 9200 + a * 10 + n,
  };
}

/** Build the script the proxy injects for one scenario version, or null for the original. */
export function buildVariant(s, variant) {
  if (variant === "original") return null;
  const out = join(RESULTS, ".variants", `${s.app}-${s.name}-${variant}.js`);
  mkdirSync(dirname(out), { recursive: true });
  if (variant === "benign") {
    const helpers = readFileSync(join(ROOT, "variants/benign/_lib.js"), "utf8");
    writeFileSync(out, `(() => {\n${helpers}\n${readFileSync(join(ROOT, s.benign.file), "utf8")}\n})();\n`);
    return out;
  }
  // Mutant: the benchmark's injector template with this requirement's bug, as runtime/init.py builds it.
  const bug = readFileSync(join(BENCHMARK, s.app, "bugs", `${s.name}.js`), "utf8");
  const template = readFileSync(join(BENCHMARK, "runtime/bug_injector.js"), "utf8");
  const section = (name) => {
    const match = [...bug.matchAll(new RegExp(`// BEGIN ${name}\\s*([\\s\\S]*?)\\s*// END ${name}`, "g"))];
    if (!match.length) throw new Error(`${s.id}: bug has no ${name}`);
    return match.at(-1)[1];
  };
  const script = template
    .replace("const isConditionMet = () => {};", section("isConditionMet"))
    .replace("const onConditionMet = () => {};", section("onConditionMet"))
    .replace("{{INJECTOR_KIND}}", `${s.app}_${s.name}`);
  // init.py activates the injector after its own login; tools here start signed in.
  const activate =
    `if (!location.pathname.startsWith(${JSON.stringify(s.appConfig.login.path)}))` +
    ` sessionStorage.setItem('__flash_ui_active__', 'true');\n`;
  writeFileSync(out, activate + script);
  return out;
}

export function setVariant(l, scriptPath) {
  writeFileSync(l.state, JSON.stringify(scriptPath ? { script: scriptPath } : {}));
}

export function resetApp(s, l) {
  execFileSync(join(ROOT, s.appConfig.reset), {
    stdio: "ignore",
    env: { ...process.env, COMPOSE_PROJECT: l.project },
  });
}

/** Sign in through the lane's proxy and save a storageState that every tool starts from. */
export async function login(s, l) {
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const { path, email, password } = s.appConfig.login;
    await page.goto(l.url + path);
    if (s.app === "bookstack") {
      await page.getByRole("textbox", { name: "Email" }).fill(email);
      await page.getByRole("textbox", { name: "Password" }).fill(password);
      await page.getByRole("button", { name: "Log In" }).click();
      await page.waitForURL((url) => !url.pathname.startsWith(path));
    } else {
      await page.locator('input[name="email"]').fill(email);
      await page.getByRole("textbox", { name: "Password" }).fill(password);
      await page.getByRole("button", { name: "Login" }).click();
      // First sign-in after a reset asks to confirm settings, as runtime/init.py does.
      await page.getByRole("button", { name: "Save" }).click({ timeout: 30_000 });
      await page.waitForLoadState("domcontentloaded");
      await page.waitForTimeout(1000);
    }
    await page.context().storageState({ path: l.auth });
  } finally {
    await browser.close();
  }
  return l.auth;
}
