import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { compile } from "@corvo/qa-engine";
import { expect, it } from "vitest";
import { loadFlow } from "./flow-loader";
import { parseYamlSource } from "./flow-source";

const root = fileURLToPath(new URL("../fixtures/flows/", import.meta.url));

it.each(["changelog", "single-alert"])("compiles the %s handbook example", async (name) => {
  const spec = await loadFlow(`${root}/${name}.flow.yaml`, root);
  expect(compile(spec)).toMatchSnapshot();
});

it("reports the group-binding example's unsupported steps with their YAML locations", async () => {
  const file = `${root}/group-binding.flow.yaml`;
  const source = parseYamlSource(file, await readFile(file, "utf8"));
  const spec = await loadFlow(file, root);
  let error: unknown;
  try {
    compile(spec, source);
  } catch (caught) {
    error = caught;
  }
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "steps[4].actor: a step must select exactly one actor"
  );
  expect((error as Error).message.replaceAll(file, "group-binding.flow.yaml")).toMatchSnapshot();
});
