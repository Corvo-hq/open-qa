// Shared harness pieces: scenarios, variants, DB reset and login.
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const BENCHMARK = join(ROOT, ".cache/benchmark");
export const RESULTS = join(ROOT, "results");
export const VARIANT_STATE = join(RESULTS, ".variant.json");
export const VARIANTS = ["original", "mutant", "benign"];

export function loadConfig() {
  return parse(readFileSync(join(ROOT, "scenarios.yaml"), "utf8"));
}

export function scenario(id) {
  const config = loadConfig();
  const entry = config.scenarios.find((s) => s.id === id);
  if (!entry) throw new Error(`Unknown scenario ${id}`);
  const [app, name] = id.split("/");
  const requirement = parse(readFileSync(join(BENCHMARK, app, "test_cases", `${name}.yaml`), "utf8"));
  return { ...entry, app, name, appConfig: config.apps[app], requirement };
}

/** The requirement as tool-neutral natural language: no ground-truth assertions. */
export function requirementText(s) {
  return s.requirement.steps
    .map((step, i) => `${i + 1}. ${step.action.trim()}\n   Expect: ${step.expectation.trim()}`)
    .join("\n");
}

/** Build the script the proxy injects for one scenario version, or null for the original. */
export function buildVariant(s, variant) {
  if (variant === "original") return null;
  const out = join(RESULTS, ".variants", `${s.app}-${s.name}-${variant}.js`);
  mkdirSync(dirname(out), { recursive: true });
  if (variant === "benign") {
    writeFileSync(out, readFileSync(join(ROOT, s.benign.file), "utf8"));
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

export function setVariant(scriptPath) {
  mkdirSync(RESULTS, { recursive: true });
  writeFileSync(VARIANT_STATE, JSON.stringify(scriptPath ? { script: scriptPath } : {}));
}

export function resetApp(s) {
  execFileSync(join(ROOT, s.appConfig.reset), { stdio: "inherit" });
}

/** Sign in once through the proxy and return a Playwright storageState shared by every tool. */
export async function login(s) {
  const { chromium } = await import("@playwright/test");
  const out = join(RESULTS, ".auth", `${s.app}.json`);
  mkdirSync(dirname(out), { recursive: true });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    const { path, email, password } = s.appConfig.login;
    await page.goto(s.appConfig.url + path);
    await page.getByRole("textbox", { name: "Email" }).fill(email);
    await page.getByRole("textbox", { name: "Password" }).fill(password);
    await page.getByRole("button", { name: "Log In" }).click();
    await page.waitForURL((url) => !url.pathname.startsWith(path));
    await page.context().storageState({ path: out });
  } finally {
    await browser.close();
  }
  return out;
}
