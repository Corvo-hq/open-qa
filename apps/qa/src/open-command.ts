import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FileRunStore } from "./adapters/file-run-store";
import { hasCode, runDirectory } from "./adapters/local-files";
import { localCommand, type LocalCommand } from "./local-command";

export async function openCommand(
  id: string,
  options: { root?: string },
  command: LocalCommand = localCommand,
  output = console.log
): Promise<number> {
  const root = resolve(options.root ?? ".qa");
  const run = await new FileRunStore(root).getRun(id);
  if (!run) throw new Error(`Run not found: ${id}`);
  const scan = run.run.metadata?.artifactScan;
  if (scan && typeof scan === "object" && !Array.isArray(scan) && scan.status === "secret-leak")
    throw new Error(
      "Report opening blocked: secret-leak; inspect the run locally and rerun after fixing the leak"
    );
  const directory = runDirectory(root, id);
  let path = directory;
  try {
    const report = join(directory, "report.html");
    const info = await lstat(report);
    if (!info.isFile() || info.isSymbolicLink()) throw new Error("Report must be a regular file");
    path = report;
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
  output(
    path === directory
      ? `Report not generated yet; opening run directory: ${path}`
      : `Opening report: ${path}`
  );
  if (process.platform !== "linux" && process.platform !== "darwin")
    throw new Error(`Open this path in your file browser: ${path}`);
  try {
    await command(process.platform === "darwin" ? "open" : "xdg-open", [path]);
  } catch {
    throw new Error(`Cannot open a desktop browser. Open this path manually: ${path}`);
  }
  return 0;
}
