import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export interface Event {
  category: string;
  title: string;
  file?: string;
  line?: number;
  column?: number;
  error?: string;
  enclosingError?: string;
  hook: boolean;
}
export interface TestReceipt {
  title: string;
  id: string;
  file: string;
  status: string;
  expected: string;
  repeat: number;
  retry: number;
  project: string;
  errors: string[];
  events: Event[];
  annotations: { type: string; description?: string }[];
}
export interface Receipt {
  status: string;
  errors: string[];
  tests: TestReceipt[];
}
export const reporter = `
const fs=require("node:fs");
module.exports=class {
  tests=[]; errors=[]; events=new Map(); order=new WeakMap(); next=0;
  onStepBegin(_test,_result,step){this.order.set(step,this.next++);}
  onError(error){this.errors.push(error.message || String(error));}
  onStepEnd(test,result,step){
    if(!["pw:api","expect","test.step"].includes(step.category))return;
    let hook=false, enclosing;
    for(let p=step.parent;p;p=p.parent){
      if(p.category==="expect"){if(!p.title.includes("toPass"))return;enclosing=p;}
      if(p.category==="hook" || p.category==="fixture")hook=true;
    }
    if(step.category==="expect" && step.title.includes("toPass") && step.steps.some(s=>s.category==="expect"))return;
    const list=this.events.get(result)||[];this.events.set(result,list);
    list.push({enclosing,order:this.order.get(step),category:step.category,hook,title:step.title,...step.location,error:step.error?.message});
  }
  onTestEnd(test,result){
    this.tests.push({id:test.id,title:test.titlePath().slice(2).join(" › "),file:test.location.file,status:result.status,
      expected:test.expectedStatus,repeat:test.repeatEachIndex,retry:result.retry,project:test.parent.project()?.name || "",
      errors:result.errors.map(e=>e.message || String(e)),events:(this.events.get(result)||[]).sort((a,b)=>a.order-b.order).map(({enclosing,...event})=>({...event,enclosingError:enclosing?.error?.message})),annotations:result.annotations||test.annotations||[]});
  }
  onEnd(result){fs.writeFileSync(process.env.OPEN_QA_VERIFY_RECEIPT,JSON.stringify({status:result.status,tests:this.tests,errors:this.errors}));}
};`;
export interface RunOptions {
  spec: string;
  dir: string;
  config?: string;
  tsconfig?: string;
  countRun?: () => void;
}
export function playwrightModules(spec: string) {
  const req = createRequire(spec);
  let manifest;
  try {
    manifest = req.resolve("playwright/package.json");
  } catch {
    manifest = createRequire(req.resolve("@playwright/test/package.json")).resolve(
      "playwright/package.json"
    );
  }
  return {
    cli: join(dirname(manifest), "cli.js"),
    test: createRequire(manifest).resolve("playwright/test"),
  };
}
export async function run(
  options: RunOptions & { repeat: number; plugin?: string; scope?: string; broken?: string }
) {
  options.countRun?.();
  const { spec, dir, plugin, scope } = options;
  const receipt = join(dir, randomUUID() + ".json");
  const args = [
    playwrightModules(spec).cli,
    "test",
    spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    "--retries=0",
    "--workers=1",
    "--forbid-only",
    "--repeat-each=" + options.repeat,
    "--output=" + join(dir, "results"),
    "--reporter=" + join(dir, "reporter.cjs"),
  ];
  if (options.tsconfig) args.push("--tsconfig", resolve(options.tsconfig));
  if (options.config) args.push("--config", resolve(options.config));
  const { code, tail } = await new Promise<{ code: number | null; tail: string }>((res, rej) => {
    const child = spawn(process.execPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        OPEN_QA_VERIFY_RECEIPT: receipt,
        PWTEST_CACHE_DIR: join(dir, "transform-cache"),
        ...(plugin && { PW_TEST_SOURCE_TRANSFORM: plugin, PW_TEST_SOURCE_TRANSFORM_SCOPE: scope }),
        ...(options.broken && {
          PLAYWRIGHT_BASE_URL: options.broken,
          PW_TEST_BASE_URL: options.broken,
        }),
      },
    });
    let tail = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => (tail = (tail + String(chunk)).slice(-3000)));
    child.once("error", rej);
    child.once("close", (code) => res({ code, tail }));
  });
  let result: Receipt;
  try {
    result = JSON.parse(await readFile(receipt, "utf8"));
  } catch {
    throw Error(`Playwright did not return test results (exit ${code}): ${tail}`);
  }
  return { code, result };
}
