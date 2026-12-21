import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { SecretRedactor } from "@corvo/qa-engine";
import { afterEach, expect, it } from "vitest";
import { scanRunArtifacts } from "./artifact-scan";
import { FileRunStore } from "./adapters/file-run-store";
import { DirArtifactStore } from "./adapters/dir-artifact-store";
import { openCommand } from "./open-command";
import { SecretManagerCredentialResolver } from "./adapters/secret-manager-credential-resolver";

const roots: string[] = [];
const secret = 'fake-only/token+秘密"\\';
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "qa-secret-scan-"));
  roots.push(root);
  const store = new FileRunStore(root);
  await store.createRun({ id: "r1", flow: "fake", startedAt: 0 });
  const directory = join(root, "runs/r1");
  const redactor = new SecretRedactor();
  redactor.add([secret]);
  return { root, directory, store, redactor };
}
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each(["personal", "team"] as const)(
  "blocks encoded artifacts containing newly resolved %s credentials",
  async (modelAccess) => {
    const { root, directory, redactor } = await fixture();
    const token = "fake-resolved-model-token";
    const resolver = new SecretManagerCredentialResolver({
      identity: { trigger: "developer", createdBy: "alice", requestedBy: "alice", modelAccess },
      credentials: {
        get: async () => ({
          userId: "alice",
          runtime: "claude-code",
          secretRef: "projects/fake-cloud/secrets/qa-user-alice-claude-code/versions/latest",
          expiresAt: null,
        }),
      },
      secrets: {
        access: async () =>
          modelAccess === "team" ? token : JSON.stringify({ kind: "claude", token }),
      },
      redactor,
      secretProject: "fake-cloud",
      team: {
        secretRef: "projects/fake-cloud/secrets/qa-team/versions/latest",
        baseUrl: "https://litellm.example.test",
      },
    });
    await resolver.resolve({ runtime: "claude-code", actor: "visitor" });
    await writeFile(join(directory, "model.txt"), Buffer.from(token).toString("base64"));
    const scan = await scanRunArtifacts(root, "r1", redactor);
    expect(scan).toMatchObject({
      status: "secret-leak",
      findings: [{ file: "model.txt", reason: "known-secret" }],
    });
    expect(JSON.stringify(scan)).not.toContain(token);
  }
);

it.each([
  "chat.json",
  "form.json",
  "console.ndjson",
  "replay.ndjson.gz",
  "report.html",
  "unreferenced.txt",
])("blocks intentional secret exposure in %s, including encoded and split values", async (file) => {
  const { root, directory, store, redactor } = await fixture();
  const text = JSON.stringify({ text: secret });
  const split = JSON.stringify([
    { textContent: secret.slice(0, 8) },
    { textContent: secret.slice(8) },
  ]);
  const contents =
    file === "replay.ndjson.gz"
      ? gzipSync(split + "\n")
      : file === "report.html"
        ? `<script id="report-data" type="application/json">${split}</script>`
        : file === "form.json"
          ? JSON.stringify({ value: encodeURIComponent(secret) })
          : file === "chat.json"
            ? JSON.stringify({ message: Buffer.from(secret).toString("base64") })
            : file === "unreferenced.txt"
              ? secret
              : text;
  await writeFile(join(directory, file), contents);
  const scan = await scanRunArtifacts(root, "r1", redactor);
  expect(scan).toMatchObject({
    status: "secret-leak",
    files: {},
    findings: [{ file, reason: "known-secret" }],
  });
  expect(JSON.stringify(scan)).not.toContain(secret);
  await store.recordArtifactScan("r1", scan);
  await expect(new DirArtifactStore(root).signedUrl("r1", file, 1)).rejects.toThrow("blocked");
  await expect(
    openCommand(
      "r1",
      { root },
      async () => {},
      () => {}
    )
  ).rejects.toThrow("secret-leak");
});

it("rejects trace archives with Cookie/Authorization rather than persisting unsupported Playwright traces", async () => {
  const { root, directory, redactor } = await fixture();
  await writeFile(
    join(directory, "trace.zip"),
    Buffer.concat([
      Buffer.from("PK\x03\x04"),
      gzipSync(JSON.stringify({ Cookie: secret, Authorization: `Bearer ${secret}` })),
    ])
  );
  expect(await scanRunArtifacts(root, "r1", redactor)).toMatchObject({
    status: "secret-leak",
    findings: [{ file: "trace.zip", reason: "unscannable" }],
  });
});

it("checks offline report resource bodies even when base64 alignment hides a token", async () => {
  const { root, directory, redactor } = await fixture();
  await writeFile(
    join(directory, "report.html"),
    `<script id="report-data" type="application/json">${JSON.stringify({ resources: { image: { mime: "image/svg+xml", css: false, content: Buffer.from(`prefix ${secret} suffix`).toString("base64") } } })}</script>`
  );
  expect((await scanRunArtifacts(root, "r1", redactor)).status).toBe("secret-leak");
});

it.each(["headers.json", "notes.txt"])(
  "decodes embedded base64 at every alignment in %s",
  async (file) => {
    const { root, directory, redactor } = await fixture();
    for (const prefix of ["bot:", "x", "xx", "xxx"]) {
      for (const encoding of ["base64", "base64url"] as const) {
        const value = `Authorization: Basic ${Buffer.from(`${prefix}${secret}:suffix`).toString(encoding)} end`;
        await writeFile(
          join(directory, file),
          file.endsWith("json") ? JSON.stringify({ value }) : value
        );
        expect(await scanRunArtifacts(root, "r1", redactor)).toMatchObject({
          status: "secret-leak",
          findings: [{ file, reason: "known-secret" }],
        });
      }
    }
  }
);

it("joins split values within a file, but never across different files", async () => {
  const { root, directory, redactor } = await fixture();
  await writeFile(join(directory, "a.json"), JSON.stringify({ text: secret.slice(0, 8) }));
  await writeFile(join(directory, "b.json"), JSON.stringify({ text: secret.slice(8) }));
  expect((await scanRunArtifacts(root, "r1", redactor)).status).toBe("passed");
  await writeFile(
    join(directory, "c.ndjson"),
    [secret.slice(0, 8), secret.slice(8)].map((text) => JSON.stringify({ text })).join("\n")
  );
  expect(await scanRunArtifacts(root, "r1", redactor)).toMatchObject({
    status: "secret-leak",
    findings: [{ file: "c.ndjson", reason: "known-secret" }],
  });
});

it.each([
  { value: { [secret]: "public" }, preserved: secret },
  { value: { kind: "agent_text" }, preserved: "agent_text" },
  { value: { type: "page" }, preserved: "page" },
])(
  "blocks secrets preserved in JSON keys or valid protocol values: %j",
  async ({ value, preserved }) => {
    const { root, directory, redactor } = await fixture();
    redactor.add([preserved]);
    expect(redactor.json(value)).toEqual(value);
    await writeFile(join(directory, "metadata.json"), JSON.stringify(redactor.json(value)));
    expect(await scanRunArtifacts(root, "r1", redactor)).toMatchObject({
      status: "secret-leak",
      findings: [{ file: "metadata.json", reason: "known-secret" }],
    });
  }
);

it("fails closed for symlinks, corrupt gzip, malformed JSON and nested unreferenced files", async () => {
  const { root, directory, redactor } = await fixture();
  await mkdir(join(directory, "extra"));
  await symlink(join(directory, "run.json"), join(directory, "extra/link"));
  await writeFile(join(directory, "broken.ndjson.gz"), Buffer.from([0x1f, 0x8b, 0]));
  await writeFile(join(directory, "broken.json"), "{");
  expect(await scanRunArtifacts(root, "r1", redactor)).toMatchObject({
    status: "secret-leak",
    files: {},
    findings: expect.arrayContaining([
      { file: "extra/link", reason: "unscannable" },
      { file: "broken.ndjson.gz", reason: "unscannable" },
      { file: "broken.json", reason: "unscannable" },
    ]),
  });
});

it("only shares bytes covered by a passing scan and blocks subsequent changes", async () => {
  const { root, directory, redactor, store } = await fixture();
  await writeFile(join(directory, "report.html"), redactor.text(`hello ${secret}`));
  const artifacts = new DirArtifactStore(root);
  await expect(artifacts.signedUrl("r1", "report.html", 1)).rejects.toThrow("blocked");
  const scan = await scanRunArtifacts(root, "r1", redactor);
  expect(scan.status).toBe("passed");
  await store.recordArtifactScan("r1", scan);
  expect(await readFile(new URL(await artifacts.signedUrl("r1", "report.html", 1)), "utf8")).toBe(
    "hello [redacted]"
  );
  await writeFile(join(directory, "report.html"), secret);
  await expect(artifacts.signedUrl("r1", "report.html", 1)).rejects.toThrow("changed");
});

it("scans an external run that omitted the empty findings list", async () => {
  const { root, directory, redactor } = await fixture();
  const before = await scanRunArtifacts(root, "r1", redactor);
  const path = join(directory, "run.json");
  const record = JSON.parse(await readFile(path, "utf8"));
  delete record.findings;
  await writeFile(path, JSON.stringify(record));
  const after = await scanRunArtifacts(root, "r1", redactor);
  expect(after.status).toBe("passed");
  expect(after.findingsSha256).toBe(before.findingsSha256);
});
