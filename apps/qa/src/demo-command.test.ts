import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { demoCommand } from "./demo-command";
import { generateReport } from "./report/generate";
vi.mock("./report/generate", () => ({ generateReport: vi.fn() }));
it("preserves a readable creation failure and leaves existing data intact", async () => {
  const root = await mkdtemp(join(process.cwd(), ".demo-test-"));
  try {
    await writeFile(join(root, "sentinel"), "keep");
    await expect(demoCommand(root)).rejects.toThrow(/already exists/);
    expect(await readFile(join(root, "sentinel"), "utf8")).toBe("keep");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it("removes its generated runs if offline report generation fails, retaining the cause", async () => {
  const parent = await mkdtemp(join(process.cwd(), ".demo-test-"));
  const root = join(parent, "demo");
  vi.mocked(generateReport).mockRejectedValueOnce(new Error("Report write failed: disk full"));
  try {
    await expect(demoCommand(root)).rejects.toThrow("Report write failed: disk full");
    await expect(stat(root)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
