import { resolve } from "node:path";
import { runExample } from "./run";

if (!process.argv[2]) throw new Error("Provide a new output directory");
for (const result of await runExample(resolve(process.argv[2])))
  process.stdout.write(`${result.id}: ${result.report}\n`);
