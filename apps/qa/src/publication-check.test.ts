import { mkdtemp, mkdir, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SecretRedactor } from "@corvo/qa-engine";
import { assertPublishableRuns } from "@corvo/qa/publication-check";
import { afterEach, expect, it } from "vitest";
import { FileRunStore } from "./adapters/file-run-store";
import { scanRunArtifacts } from "./artifact-scan";

const roots: string[] = [];
const secret = "synthetic-publication-secret";
const blocked = "Artifact publication check failed; upload blocked";
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-publication-"));
  roots.push(root);
  const store = new FileRunStore(root);
  await store.createRun({ id: "run-1", flow: "synthetic", startedAt: 0 });
  const directory = join(root, "runs/run-1");
  await writeFile(join(directory, "report.html"), "synthetic report");
  async function receipt() {
    await store.recordArtifactScan(
      "run-1",
      await scanRunArtifacts(root, "run-1", new SecretRedactor())
    );
  }
  return { root, store, directory, receipt };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("accepts unchanged artifacts covered by passing receipts without writing files", async () => {
  const { root, directory, receipt } = await fixture();
  await receipt();
  const before = await readFile(join(directory, "run.json"), "utf8");
  await expect(assertPublishableRuns(root, [secret])).resolves.toBeUndefined();
  expect(await readFile(join(directory, "run.json"), "utf8")).toBe(before);
});

it.each(["missing", "failed", "malformed"])("blocks a %s receipt", async (state) => {
  const { root, store, directory } = await fixture();
  if (state === "failed")
    await store.recordArtifactScan("run-1", { status: "secret-leak", files: {}, findings: [] });
  if (state === "malformed") {
    const path = join(directory, "run.json");
    const record = JSON.parse(await readFile(path, "utf8"));
    record.run.metadata = { artifactScan: { status: "passed" } };
    await writeFile(path, JSON.stringify(record));
  }
  await expect(assertPublishableRuns(root, [])).rejects.toThrow(blocked);
});

it.each(["change", "add", "delete"])(
  "blocks artifacts that %s after the receipt",
  async (action) => {
    const { root, directory, receipt } = await fixture();
    await receipt();
    const file = join(directory, "report.html");
    if (action === "delete") await unlink(file);
    else await writeFile(action === "add" ? join(directory, "extra.txt") : file, "changed");
    await expect(assertPublishableRuns(root, [])).rejects.toThrow(blocked);
  }
);

it.each(["plain", "base64", "split"])(
  "rescans unchanged artifacts for newly supplied %s secrets",
  async (encoding) => {
    const { root, directory, receipt } = await fixture();
    const value =
      encoding === "split"
        ? [{ text: secret.slice(0, 10) }, { text: secret.slice(10) }]
        : { text: encoding === "base64" ? Buffer.from(secret).toString("base64") : secret };
    await writeFile(join(directory, "recording.json"), JSON.stringify(value));
    await receipt();
    await expect(assertPublishableRuns(root, [])).resolves.toBeUndefined();
    await expect(assertPublishableRuns(root, new Set([secret]))).rejects.toThrow(blocked);
  }
);

it("checks every run, including one without metadata", async () => {
  const { root, receipt } = await fixture();
  await receipt();
  await mkdir(join(root, "runs/run-2"));
  await expect(assertPublishableRuns(root, [])).rejects.toThrow(blocked);
});

it.each(["missing-root", "invalid-json", "symlink"])(
  "hides sensitive paths, parser details and causes on %s failure",
  async (failure) => {
    const { root, directory, receipt } = await fixture();
    await receipt();
    let target = root;
    if (failure === "missing-root") target = join(root, secret);
    if (failure === "invalid-json")
      await writeFile(join(directory, "run.json"), `{ "${secret}": invalid`);
    if (failure === "symlink") await symlink(directory, join(root, "runs", secret));
    const error = await assertPublishableRuns(target, [secret]).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(blocked);
    expect((error as Error).cause).toBeUndefined();
    expect(String(error)).not.toContain(secret);
    expect((error as Error).stack).not.toContain(secret);
  }
);

it("requires a rescan for legacy or changed finding evidence", async () => {
  const { root, directory, receipt } = await fixture();
  await receipt();
  const path = join(directory, "run.json");
  const stored = JSON.parse(await readFile(path, "utf8"));
  stored.findings = [
    { category: "functional", severity: "low", description: "Updated", shots: [], eventSeqs: [] },
  ];
  await writeFile(path, JSON.stringify(stored));
  await expect(assertPublishableRuns(root, [])).rejects.toThrow("Rerun this flow");
  delete stored.run.metadata.artifactScan.findingsSha256;
  await writeFile(path, JSON.stringify(stored));
  await expect(assertPublishableRuns(root, [])).rejects.toThrow("Rerun this flow");
});
