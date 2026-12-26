import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir, rename } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, basename } from "node:path";
import { inspectSpec, type AssertionSite } from "./inspect";
import { transform } from "./mutation";

interface Receipt {
  status: string;
  errors: string[];
  tests: {
    title: string;
    file: string;
    status: string;
    expected: string;
    repeat: number;
    retry: number;
    project: string;
    errors: string[];
    assertions: {
      title: string;
      hook?: boolean;
      file?: string;
      line?: number;
      column?: number;
      error?: string;
    }[];
  }[];
}
const reporter = `
const fs=require("node:fs");
module.exports=class {
  tests=[];errors=[];steps=new Map();
  onError(error){this.errors.push(error.message || String(error));}
  onStepEnd(test,result,step){
    if(step.category !== "expect") return;
    // expect.poll may report its internal matcher as a nested expect step.
    let hook=false;
    for(let parent=step.parent; parent; parent=parent.parent) {
      if(parent.category==="expect") return;
      if(parent.category==="hook" || parent.category==="fixture") hook=true;
    }
    const list=this.steps.get(result)||[]; this.steps.set(result,list);
    list.push({hook,title:step.title,...step.location,error:step.error?.message});
  }
  onTestEnd(test,result){
    this.tests.push({title:test.titlePath().slice(2).join(" › "),file:test.location.file,status:result.status,
      expected:test.expectedStatus,repeat:test.repeatEachIndex,retry:result.retry,project:test.parent.project()?.name || "",
      errors:result.errors.map(e=>e.message || String(e)),assertions:this.steps.get(result)||[]});
  }
  onEnd(result){fs.writeFileSync(process.env.OPEN_QA_VERIFY_RECEIPT,JSON.stringify({status:result.status,tests:this.tests,errors:this.errors}));}
};`;
async function run(options: {
  spec: string;
  dir: string;
  config?: string;
  repeat: number;
  plugin?: string;
  scope?: string;
}) {
  const { spec, dir, plugin, scope } = options;
  const req = createRequire(spec);
  let manifest: string;
  try {
    manifest = req.resolve("playwright/package.json");
  } catch {
    manifest = createRequire(req.resolve("@playwright/test/package.json")).resolve(
      "playwright/package.json"
    );
  }
  const cli = join(dirname(manifest), "cli.js");
  const receipt = join(dir, randomUUID() + ".json");
  const args = [
    cli,
    "test",
    spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "--retries=0",
    "--workers=1",
    "--forbid-only",
    `--repeat-each=${options.repeat}`,
    `--output=${join(dir, "results")}`,
    `--reporter=${join(dir, "reporter.cjs")}`,
  ];
  if (options.config) args.push("--config", resolve(options.config));
  const { code, tail } = await new Promise<{ code: number | null; tail: string }>((res, rej) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OPEN_QA_VERIFY_RECEIPT: receipt,
        PWTEST_CACHE_DIR: join(dir, "transform-cache"),
        ...(plugin && { PW_TEST_SOURCE_TRANSFORM: plugin, PW_TEST_SOURCE_TRANSFORM_SCOPE: scope }),
      },
    });
    let tail = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        tail = (tail + String(chunk)).slice(-3000);
      });
    child.once("error", rej);
    child.once("close", (code) => res({ code, tail }));
  });
  let result: Receipt;
  try {
    result = JSON.parse(await readFile(receipt, "utf8")) as Receipt;
  } catch {
    throw new Error(`Playwright did not return test results (exit ${code}): ${tail}`);
  }
  return { code, result };
}

function baselineProblems(result: Receipt, spec: string) {
  const problems: string[] = [...result.errors];
  const repeats = new Map<string, number[]>();
  if (result.status !== "passed" || !result.tests.length)
    problems.push("Baseline did not pass three clean runs");
  for (const test of result.tests) {
    if (test.file !== spec) {
      problems.push("Unexpected test file or project dependency: " + basename(test.file));
      continue;
    }
    if (test.expected !== "passed" || test.status !== "passed" || test.retry !== 0)
      problems.push(test.title + " " + test.status + ": " + (test.errors[0] ?? test.expected));
    if (!test.assertions.some((a) => !a.hook)) problems.push(test.title + " ran without expect");
    const key = JSON.stringify([test.title, test.project]);
    repeats.set(key, [...(repeats.get(key) ?? []), test.repeat]);
  }
  for (const [key, indexes] of repeats)
    if (indexes.sort().join() !== "0,1,2") problems.push(key + " missing clean repetitions");
  return problems;
}

interface Proof {
  location: string;
  source: string;
  requirements: string[];
  kind?: string;
  reason?: string;
  killed: boolean;
  failure?: string;
  test?: string;
}
async function prove(
  site: AssertionSite,
  options: { spec: string; dir: string; config?: string },
  context: string[]
): Promise<Proof> {
  const base = {
    source: site.source,
    location: `${relative(dirname(options.spec), site.file)}:${site.line}:${site.column}`,
    requirements: site.requirements.length ? site.requirements : context,
  };
  for (const forced of [false, true]) {
    const tag = "open-qa-" + randomUUID();
    const { plugin, kind, reason } = transform(site, tag, forced);
    const path = join(options.dir, tag + ".cjs");
    await writeFile(path, plugin);
    const { code, result } = await run({ ...options, repeat: 1, plugin: path, scope: site.file });
    const failed = result.tests.filter((t) => t.status !== "passed");
    if (
      !forced &&
      kind === "dom" &&
      failed.length &&
      failed.every((t) => t.errors.every((e) => e.includes("Error: OPEN_QA_NO_MUTATION_TARGET")))
    )
      continue;
    const killed =
      code === 1 &&
      result.status === "failed" &&
      !result.errors.length &&
      failed.length > 0 &&
      failed.every(
        (t) =>
          t.status === "failed" &&
          t.expected === "passed" &&
          t.errors.length &&
          t.errors.every((e) => e.includes(tag)) &&
          t.assertions.some((a) => a.error?.includes(tag) && a.title.includes(tag))
      );
    return {
      ...base,
      kind,
      reason,
      killed,
      test: failed[0]?.title,
      failure:
        failed[0]?.errors[0]?.replaceAll(tag, "[target assertion]") ??
        result.errors[0] ??
        "Mutation survived or target did not run",
    };
  }
  throw new Error("Missing assertion proof");
}

export async function verifyPlaywright(
  file: string,
  options: { out?: string; config?: string } = {}
) {
  const spec = resolve(file);
  const { sites, problems } = inspectSpec(spec);
  const path = resolve(options.out ?? spec + ".verify.json");
  if (path === spec || sites.some((site) => site.file === path))
    throw new Error("Choose a report path separate from test sources");
  const dir = await mkdtemp(join(tmpdir(), "open-qa-verify-"));
  const proofs: Proof[] = [];
  let baseline: { title: string; project: string; repeat: number; status: string }[] = [];
  try {
    await writeFile(join(dir, "reporter.cjs"), reporter);
    if (!problems.length) {
      const { code, result } = await run({ spec, dir, config: options.config, repeat: 3 });
      baseline = result.tests.map(({ title, project, repeat, status }) => ({
        title,
        project,
        repeat,
        status,
      }));
      problems.push(...baselineProblems(result, spec));
      if (code !== 0 && !problems.length) problems.push("Playwright exited " + code);
      // Each runtime matcher must correspond to inspected source, including imported helpers.
      const covered = new Map<AssertionSite, Set<string>>();
      for (const test of result.tests)
        for (const step of test.assertions) {
          const candidates = sites.filter(
            (s) =>
              s.file === step.file && s.line <= Number(step.line) && s.endLine >= Number(step.line)
          );
          if (!candidates.length) {
            problems.push(
              "Unrecognized runtime assertion in " +
                test.title +
                ": " +
                step.title +
                " (" +
                step.file +
                ":" +
                step.line +
                ")"
            );
            continue;
          }
          for (const s of candidates) {
            const titles = covered.get(s) ?? new Set<string>();
            titles.add(test.title);
            covered.set(s, titles);
          }
        }
      for (const site of sites)
        if (!covered.has(site)) problems.push("Unexecuted assertion: " + site.source);
      if (!problems.length)
        for (const site of sites)
          proofs.push(
            await prove(site, { spec, dir, config: options.config }, [...(covered.get(site) ?? [])])
          );
    }
  } catch (error) {
    problems.push(error instanceof Error ? error.message : "Playwright verification failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  for (const site of sites.slice(proofs.length))
    proofs.push({
      source: site.source,
      location: `${relative(dirname(spec), site.file)}:${site.line}:${site.column}`,
      requirements: site.requirements,
      killed: false,
      kind: "unverified",
      reason: "Verification stopped before this mutation",
    });
  const passed =
    !problems.length && proofs.length === sites.length && proofs.every((p) => p.killed);
  const report = {
    version: 1,
    spec: basename(spec),
    passed,
    baseline,
    problems: [...new Set(problems)],
    assertions: proofs,
  };
  await mkdir(dirname(path), { recursive: true });
  const temp = path + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
  const summary = [
    `${passed ? "PASS" : "FAIL"}  ${basename(spec)}  ${baseline.filter((t) => t.status === "passed").length} baseline passes  ${proofs.filter((p) => p.killed).length}/${sites.length} failure proofs`,
    ...report.problems,
    ...proofs.map(
      (p) =>
        `${p.requirements.join(" / ")}\n  ${p.location}  ${p.source}\n  ${p.killed ? "failed at target" : "unproven"} (${p.kind === "inversion" ? "weaker: inversion" : p.kind}) ${p.reason ?? ""}`
    ),
    path,
  ].join("\n");
  return { report, summary };
}
