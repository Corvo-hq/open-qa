import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { reportFixture } from "../src/report/testing/fixture";
import { generateReport } from "../src/report/generate";

if (!process.argv[2]) throw new Error("Provide a new output directory");
const root = resolve(process.argv[2]);
await mkdir(root, { mode: 0o700 });
const directory = join(root, "runs", "synthetic-report");
await mkdir(directory, { recursive: true });
await reportFixture(directory);
process.stdout.write(`${await generateReport(root, "synthetic-report")}\n`);
