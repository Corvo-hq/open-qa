import { parseArgs } from "node:util";
import { startTestbed } from "./server";

const { values } = parseArgs({ options: { port: { type: "string", default: "0" } } });
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535)
  throw new Error("Port must be an integer from 0 to 65535");
const site = await startTestbed(port);
console.log(`QA testbed listening on ${site.origin}`);
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void site.close().then(() => process.exit(0));
  });
}
