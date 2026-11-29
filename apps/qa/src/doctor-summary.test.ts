import { mkdtemp, readFile, writeFile, rm, symlink, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { doctorCommand } from "./doctor-command";

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "doctor-summary-"));
  roots.push(root);
  await writeFile(
    join(root, "config.yaml"),
    "projectId: demo\ntimeZone: Asia/Taipei\ntargets: {local: {url: 'http://localhost:3000', allow: [localhost]}}\n"
  );
  return root;
}
const adapters = () => ({
  command: vi.fn(async () => {}),
  login: vi.fn(async () => {}),
  leaseLock: vi.fn(async () => {}),
  fetch: vi.fn(async () => new Response("ok")),
  output: vi.fn(),
});
it("saves only allowlisted presence and bounded check results, including failures", async () => {
  const root = await fixture();
  await writeFile(
    join(root, ".env.local"),
    "QA_LITELLM_API_KEY=SECRET_SENTINEL\nUNLISTED_SECRET=NEVER_SAVE\n",
    { mode: 0o600 }
  );
  const deps = adapters();
  deps.login.mockRejectedValueOnce(new Error("PRIVATE_ERROR"));
  expect(await doctorCommand({ root, save: true }, deps)).toBe(2);
  const raw = await readFile(join(root, "doctor-summary.json"), "utf8");
  expect(raw).not.toMatch(/SECRET_SENTINEL|NEVER_SAVE|PRIVATE_ERROR|suffix|hash|length/);
  const summary = JSON.parse(raw);
  expect(summary.presence).toContainEqual({ key: "QA_LITELLM_API_KEY", state: "set" });
  expect(summary.checks).toContainEqual({
    id: "login",
    status: "failed",
    checkedAt: expect.any(String),
  });
  expect(summary.checks).toContainEqual({ id: "gmail", status: "not_checked", checkedAt: null });
  expect((await stat(join(root, "doctor-summary.json"))).mode & 0o777).toBe(0o600);
});
it("records unknown presence when the credential file cannot be inspected", async () => {
  const root = await fixture();
  await writeFile(join(root, ".env.local"), "QA_GMAIL_CLIENT_SECRET=SECRET", { mode: 0o644 });
  await doctorCommand({ root, save: true }, adapters());
  const summary = JSON.parse(await readFile(join(root, "doctor-summary.json"), "utf8"));
  expect(summary.presence.every((item: { state: string }) => item.state === "unknown")).toBe(true);
});
it("leaves an existing summary alone without --save and rejects linked destinations", async () => {
  const root = await fixture();
  const destination = join(root, "doctor-summary.json");
  await writeFile(destination, "preserve");
  await doctorCommand({ root }, adapters());
  expect(await readFile(destination, "utf8")).toBe("preserve");
  await rm(destination);
  await writeFile(join(root, "other.json"), "preserve");
  await symlink(join(root, "other.json"), destination);
  expect(await doctorCommand({ root, save: true }, adapters())).toBe(2);
  expect(await readFile(join(root, "other.json"), "utf8")).toBe("preserve");
});
