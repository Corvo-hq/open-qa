import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { compile } from "@corvo/qa-engine";
import { expect, it } from "vitest";
import { loadFlow } from "./flow-loader";
import { parseYamlSource } from "./flow-source";

const root = fileURLToPath(new URL("../fixtures/flows/", import.meta.url));

it("compiles the changelog handbook example", async () => {
  const spec = await loadFlow(`${root}/changelog.flow.yaml`, root);
  expect(compile(spec)).toMatchSnapshot();
});

async function compileError(name: string) {
  const file = `${root}/${name}.flow.yaml`;
  const source = parseYamlSource(file, await readFile(file, "utf8"));
  const spec = await loadFlow(file, root);
  let error: unknown;
  try {
    compile(spec, source);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  return (error as Error).message.replaceAll(file, `${name}.flow.yaml`);
}

it("reports the group-binding example's unsupported steps with their YAML locations", async () => {
  const message = await compileError("group-binding");
  expect(message).toContain("steps[4].actor: a step must select exactly one actor");
  expect(message).toMatchSnapshot();
});

it("reports the single-alert example's system run step with its YAML location", async () => {
  const message = await compileError("single-alert");
  expect(message).toContain(
    "steps[0].actor: step fire runs on system actor ops; the conductor does not support steps on system actors yet"
  );
  expect(message).toContain(
    "steps[0].run: step fire uses run; the conductor does not support run yet"
  );
  expect(message).toMatchSnapshot();
});
