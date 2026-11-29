import { randomUUID } from "node:crypto";
import { lstat, open, realpath, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { doctorSummarySchema, type DoctorSummary } from "@corvo/qa-inspect/diagnostics";

export async function saveDoctorSummary(root: string, summary: DoctorSummary) {
  const safe = doctorSummarySchema.parse(summary);
  const directory = await realpath(root);
  const destination = join(directory, "doctor-summary.json");
  try {
    const stat = await lstat(destination);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Invalid summary destination");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const temporary = join(directory, `.doctor-summary-${randomUUID()}.tmp`);
  try {
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(JSON.stringify(safe) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
