#!/usr/bin/env node
// For test authors: run one spec against a freshly reset ORIGINAL app on one lane, signed in.
//   node harness/try-spec.mjs <app>/<name> <spec file> [lane]
import { spawn, spawnSync } from "node:child_process";
import { lane, login, resetApp, scenario, setVariant } from "./lib.mjs";

const [id, spec, n = "4"] = process.argv.slice(2);
const s = scenario(id);
const l = lane(s.app, Number(n));
setVariant(l, null);
const proxy = spawn("node", ["sut/proxy.mjs", "--listen", String(l.proxyPort), "--upstream", l.upstream, "--state", l.state], { stdio: "ignore" });
await new Promise((r) => setTimeout(r, 800));
try {
  resetApp(s, l);
  await login(s, l);
  const r = spawnSync("npx", ["playwright", "test", "-c", "tools/playwright/playwright.config.ts", "--reporter=list", spec], {
    stdio: "inherit",
    env: { ...process.env, BASE_URL: l.url, STORAGE_STATE: l.auth, CTRF_DIR: "/tmp/try-spec-ctrf" },
  });
  process.exitCode = r.status;
} finally {
  proxy.kill();
}
