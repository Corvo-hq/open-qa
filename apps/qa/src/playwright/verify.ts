import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile, mkdir, rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, resolve, relative, basename } from "node:path";
import {
  projectTsconfig,
  inspectSpec,
  type AssertionSite,
  type ActionSite,
  type Site,
} from "./inspect";
import { transform, omitAction } from "./mutation";
import {
  reporter,
  run,
  playwrightModules,
  type Receipt,
  type TestReceipt,
  type Event,
  type RunOptions,
} from "./runner";

const assertionEvents = (test: TestReceipt) => test.events.filter((e) => e.category === "expect");
const identity = (t: TestReceipt) => JSON.stringify([t.project, t.title]);
function causedFailure(event: Event, test: TestReceipt) {
  return (
    !!event.error &&
    [event.error, event.enclosingError].some(
      (error) => error && test.errors[0]?.includes(error.slice(0, 160))
    )
  );
}
function contains(site: Site, event: Event) {
  if (event.file !== site.file || !event.line || !event.column) return false;
  const { line, column } = event;
  return (
    line >= site.line &&
    line <= site.endLine &&
    (line !== site.line || column >= site.column) &&
    (line !== site.endLine || column <= site.endColumn)
  );
}
function locate<T extends Site>(sites: T[], event: Event) {
  const matches = sites
    .filter((s) => contains(s, event))
    .sort((a, b) => a.source.length - b.source.length);
  return matches[0];
}
const location = (site: Site, spec: string) =>
  relative(dirname(spec), site.file) + ":" + site.line + ":" + site.column;
function baselineProblems(result: Receipt, spec: string) {
  const problems = [...result.errors],
    repeats = new Map<string, number[]>();
  const targets = result.tests.filter((t) => t.file === spec);
  if (result.status !== "passed" || !targets.length)
    problems.push("Baseline did not pass three clean runs");
  for (const t of targets) {
    if (t.expected !== "passed" || t.status !== "passed" || t.retry !== 0)
      problems.push(t.title + " " + t.status + ": " + (t.errors[0] ?? t.expected));
    if (!assertionEvents(t).some((e) => !e.hook)) problems.push(t.title + " ran without expect");
    const key = identity(t);
    repeats.set(key, [...(repeats.get(key) ?? []), t.repeat]);
  }
  for (const [key, indices] of repeats)
    if (indices.sort().join() !== "0,1,2") problems.push(key + " missing clean repetitions");
  return problems;
}
async function pluginFile(dir: string, source: string) {
  const path = join(dir, randomUUID() + ".cjs");
  await writeFile(path, source);
  return path;
}
async function sensitivity(site: AssertionSite, opts: RunOptions, users: TestReceipt[]) {
  const base = {
    source: site.source,
    location: location(site, opts.spec),
    requirements: site.requirements.length ? site.requirements : users.map((t) => t.title),
  };
  for (const fallback of [false, true]) {
    const tag = "open-qa-" + randomUUID(),
      mutation = transform(site, tag, fallback);
    const plugin = await pluginFile(opts.dir, mutation.plugin);
    const { code, result } = await run({ ...opts, repeat: 1, plugin, scope: site.file });
    const targets = result.tests.filter(
      (t) => users.some((u) => identity(u) === identity(t)) && t.file === opts.spec
    );
    if (
      !fallback &&
      mutation.kind === "dom" &&
      targets.some((t) => t.errors.some((e) => e.includes("OPEN_QA_NO_MUTATION_TARGET"))) &&
      targets.every(
        (t) =>
          t.errors.length &&
          t.errors.every((e) => e.includes(tag) || e.includes("OPEN_QA_NO_MUTATION_TARGET"))
      )
    )
      continue;
    const tests = users.map((u) => {
      const t = targets.find((t) => identity(t) === identity(u));
      const failed =
        !!t &&
        t.status === "failed" &&
        t.expected === "passed" &&
        assertionEvents(t).some(
          (e) => e.error?.includes(tag) && e.title.includes(tag) && causedFailure(e, t)
        );
      return {
        title: u.title,
        project: u.project,
        failed,
        message: (t?.errors[0] ?? result.errors[0])?.replaceAll(tag, "[target assertion]"),
      };
    });
    return {
      ...base,
      kind: mutation.kind,
      reason: mutation.reason,
      sensitive:
        code === 1 &&
        !result.errors.length &&
        tests.length > 0 &&
        tests.every((t) => t.failed) &&
        result.tests.every((t) => targets.includes(t) || t.status === "passed"),
      tests,
    };
  }
  throw Error("Missing sensitivity result");
}
interface Interaction {
  site: ActionSite;
  test: TestReceipt;
  occurrence: number;
  nextChecks: AssertionSite[];
}
function interactions(test: TestReceipt, actions: ActionSite[], sites: AssertionSite[]) {
  const result: Interaction[] = [],
    counts = new Map<ActionSite, number>();
  for (const e of test.events) {
    if (e.category === "pw:api") {
      const site = locate(actions, e);
      if (!site) continue;
      const occurrence = (counts.get(site) ?? 0) + 1;
      counts.set(site, occurrence);
      result.push({ test, site, occurrence, nextChecks: [] });
    } else if (e.category === "expect") {
      const s = locate(sites, e);
      if (s) result.at(-1)?.nextChecks.push(s);
    }
  }
  return result;
}
async function omission(
  item: Interaction,
  opts: RunOptions,
  sites: AssertionSite[],
  actions: ActionSite[],
  hook: string,
  marker: string
) {
  const { site, test, occurrence, nextChecks } = item;
  const plugin = await pluginFile(opts.dir, omitAction(site, hook, occurrence, test.id));
  const { code, result } = await run({ ...opts, repeat: 1, plugin, scope: site.file });
  const t = result.tests.find((t) => t.file === opts.spec && identity(t) === identity(test));
  let outcome: "assertion" | "later-action" | "survived" | "unverified" = "unverified";
  const skipped =
    t?.events.findIndex((e) => e.category === "test.step" && e.title === marker) ?? -1;
  const following = t?.events.slice(skipped + 1);
  const error = following?.find(
    (e) => e.error && (e.category === "expect" || e.category === "pw:api")
  );
  const matcher = error && error.category === "expect" ? locate(sites, error) : undefined;
  const laterAction = error && error.category === "pw:api" ? locate(actions, error) : undefined;
  const actualError = error && t && causedFailure(error, t);
  if (t && skipped >= 0 && !result.errors.length) {
    if (t.status === "passed") outcome = "survived";
    else if (
      code === 1 &&
      actualError &&
      ["failed", "timedOut"].includes(t.status) &&
      t.expected === "passed" &&
      result.tests.every((other) => other === t || other.status === "passed")
    ) {
      if (matcher && (!nextChecks.length || nextChecks.includes(matcher))) outcome = "assertion";
      else if (
        !nextChecks.length &&
        laterAction &&
        /timed?\s*out|timeout/i.test(error?.error ?? "")
      )
        outcome = "later-action";
    }
  }
  return {
    test: test.title,
    project: test.project,
    location: location(site, opts.spec),
    source: site.source,
    occurrence,
    outcome,
    expectedAssertions: nextChecks.map((s) => location(s, opts.spec)),
    failureLocation: matcher
      ? location(matcher, opts.spec)
      : laterAction
        ? location(laterAction, opts.spec)
        : undefined,
    failure: t?.errors[0] ?? result.errors[0],
  };
}
// A run that never actually visited the supplied deployment cannot be evidence against it.
async function brokenDeployment(url: string, opts: RunOptions, users: TestReceipt[]) {
  const destination = new URL(url);
  if (
    !["http:", "https:"].includes(destination.protocol) ||
    destination.username ||
    destination.password
  )
    throw Error("Invalid broken deployment URL");
  const runtime = JSON.stringify(playwrightModules(opts.spec).test),
    target = JSON.stringify(destination.href);
  const load = `process.getBuiltinModule("module").createRequire(${runtime})(${runtime})`;
  const hook = `${load}.test.use({baseURL:${target}});
    ${load}.test.beforeEach(async ({page},info)=>{
      const target=new URL(${target}); const observe=frame=>{
        const current=new URL(frame.url(),target);
        const prefix=target.pathname.replace(/\\/$/,"");
        if(frame===page.mainFrame() && current.origin===target.origin && (!prefix || current.pathname===prefix || current.pathname.startsWith(prefix+"/"))
          && (!target.search || current.search===target.search) && !info.annotations.some(a=>a.type==="open-qa-broken-origin"))
          info.annotations.push({type:"open-qa-broken-origin",description:target.origin});
      };observe(page.mainFrame());page.on("framenavigated",observe);
    });`;
  const plugin = await pluginFile(
    opts.dir,
    `module.exports=({template})=>({visitor:{Program:{exit(path,state){if(state.filename===${JSON.stringify(opts.spec)})path.pushContainer("body",template.statements.ast(${JSON.stringify(hook)}));}}}});`
  );
  const { code, result } = await run({ ...opts, repeat: 1, plugin, scope: opts.spec, broken: url });
  const tests = users.map((u) => {
    const t = result.tests.find((t) => t.file === opts.spec && identity(t) === identity(u));
    return {
      test: u.title,
      project: u.project,
      reached:
        t?.annotations.some(
          (a) => a.type === "open-qa-broken-origin" && a.description === destination.origin
        ) ?? false,
      status: t?.status ?? "missing",
      atAssertion: !!t && assertionEvents(t).some((e) => causedFailure(e, t)),
      failure: t?.errors[0],
    };
  });
  return {
    url,
    detected:
      code === 1 &&
      !result.errors.length &&
      tests.length > 0 &&
      tests.every((t) => t.reached && ["failed", "timedOut"].includes(t.status)) &&
      result.tests.every((t) => t.file === opts.spec || t.status === "passed"),
    tests,
  };
}

export async function verifyPlaywright(
  file: string,
  options: { out?: string; config?: string; brokenUrl?: string[]; tsconfig?: string } = {}
) {
  const started = Date.now(),
    spec = resolve(file),
    out = resolve(options.out ?? spec + ".verify.json");
  let config: string | undefined;
  let inspection: ReturnType<typeof inspectSpec>;
  try {
    config = options.tsconfig ? resolve(options.tsconfig) : projectTsconfig(options.config);
    inspection = inspectSpec(spec, config);
  } catch (error) {
    inspection = {
      sites: [],
      actions: [],
      notices: [],
      files: [spec],
      problems: [error instanceof Error ? error.message : "Could not inspect the spec"],
    };
  }
  const { sites, actions, problems, notices } = inspection;
  if (
    inspection.files.includes(out) ||
    out === config ||
    (options.config && out === resolve(options.config))
  )
    throw Error("Choose a report path separate from test sources and configuration");
  let playwrightInvocations = 0;
  const dir = await mkdtemp(join(tmpdir(), "open-qa-verify-"));
  const opts = {
    spec,
    dir,
    config: options.config,
    tsconfig: config,
    countRun: () => {
      playwrightInvocations++;
    },
  };
  const assertions: Awaited<ReturnType<typeof sensitivity>>[] = [];
  const omitted: Awaited<ReturnType<typeof omission>>[] = [];
  const broken: Awaited<ReturnType<typeof brokenDeployment>>[] = [];
  let baseline: { title: string; project: string; repeat: number; status: string }[] = [];
  try {
    await writeFile(join(dir, "reporter.cjs"), reporter);
    if (!problems.length) {
      const { code, result } = await run({ ...opts, repeat: 3 });
      const targets = result.tests.filter((t) => t.file === spec),
        users = targets.filter((t) => t.repeat === 0);
      baseline = targets.map(({ title, project, repeat, status }) => ({
        title,
        project,
        repeat,
        status,
      }));
      problems.push(...baselineProblems(result, spec));
      if (code !== 0 && !problems.length) problems.push("Playwright exited " + code);
      const coverage = new Map<AssertionSite, Set<TestReceipt>>();
      for (const t of users)
        for (const e of t.events) {
          if (
            e.category === "pw:api" &&
            /^(?:Click|Double click|Navigate|Fill|Clear|Press|Select option|Check|Uncheck|Hover|Drag|Mouse (?:move|wheel|click|up|down)|Tap|Type|Set input files)\b/i.test(
              e.title
            ) &&
            !locate(actions, e)
          )
            problems.push(
              "Unrecognized state-changing Playwright call in " +
                t.title +
                ": " +
                e.title.split(" ")[0]
            );
        }
      for (const t of users)
        for (const e of assertionEvents(t)) {
          const s = locate(sites, e);
          if (!s) {
            problems.push(
              "Unrecognized runtime assertion in " +
                t.title +
                ": " +
                e.title +
                " (" +
                (e.file ? relative(dirname(spec), e.file) : "unknown") +
                ":" +
                e.line +
                ")"
            );
            continue;
          }
          const tests = coverage.get(s) ?? new Set();
          tests.add(t);
          coverage.set(s, tests);
        }
      for (const t of targets.filter((t) => t.repeat > 0)) {
        const base = users.find((u) => identity(u) === identity(t));
        if (!base) continue;
        const original = interactions(base, actions, sites).map((i) => location(i.site, spec));
        const repeated = interactions(t, actions, sites).map((i) => location(i.site, spec));
        const matcherSet = (x: TestReceipt) =>
          [
            ...new Set(
              assertionEvents(x)
                .map((e) => locate(sites, e))
                .filter((s) => !!s)
                .map((s) => location(s, spec))
            ),
          ].sort();
        if (
          JSON.stringify(original) !== JSON.stringify(repeated) ||
          JSON.stringify(matcherSet(t)) !== JSON.stringify(matcherSet(base))
        )
          problems.push(
            t.title + " exercised different actions or assertions across clean repetitions"
          );
      }
      for (const s of sites)
        if (!coverage.has(s)) problems.push("Unexecuted assertion: " + s.source);
      if (!problems.length) {
        const hook = join(dir, "action.cjs");
        const marker = "[open-qa omitted " + randomUUID() + "]";
        await writeFile(
          hook,
          `const {test}=require(${JSON.stringify(playwrightModules(spec).test)});const counts=new WeakMap();
          exports.omit=(id,n)=>{const info=test.info();if(info.testId!==id)return false;const current=(counts.get(info)||0)+1;counts.set(info,current);return current===n};
          exports.skipped=()=>test.step(${JSON.stringify(marker)},async()=>{});`
        );
        for (const url of options.brokenUrl ?? []) {
          broken.push(await brokenDeployment(url, opts, users));
        }
        const used = new Set<ActionSite>();
        for (const t of users)
          for (const i of interactions(t, actions, sites)) {
            used.add(i.site);
            omitted.push(await omission(i, opts, sites, actions, hook, marker));
          }
        for (const a of actions)
          if (!used.has(a)) {
            const label =
              "Possible action was not observed in Playwright: " +
              location(a, spec) +
              " " +
              a.source;
            // Method names such as check() also belong to ordinary page objects.
            if (/^(?:page|context|browser)\b|\.(?:getByRole|getByText|locator)\(/.test(a.source))
              problems.push(label);
            else notices.push(label);
          }
        for (const s of sites) {
          assertions.push(await sensitivity(s, opts, [...(coverage.get(s) ?? [])]));
        }
        for (const t of users) {
          const same = (r: { project: string; test: string }) =>
            r.test === t.title && r.project === t.project;
          const upstreamMatcher =
            omitted.some((a) => same(a) && a.outcome === "assertion") ||
            broken.some((b) => b.detected && b.tests.some((r) => same(r) && r.atAssertion));
          if (
            !upstreamMatcher &&
            !assertions.some(
              (s) =>
                s.kind !== "inversion" &&
                s.sensitive &&
                s.tests.some((r) => r.title === t.title && r.project === t.project)
            )
          )
            problems.push(t.title + " has only inversion or unverified assertion sensitivity");
          if (
            !omitted.some((a) => same(a) && a.outcome === "assertion") &&
            !broken.some((b) => b.detected && b.tests.some(same))
          )
            problems.push(t.title + " has no assertion-backed omission or known-broken result");
        }
      }
    }
  } catch (e) {
    problems.push(e instanceof Error ? e.message : "Playwright verification failed");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  const passed =
    !problems.length &&
    assertions.length === sites.length &&
    assertions.every((r) => r.sensitive) &&
    omitted.every((a) => a.outcome === "assertion" || a.outcome === "later-action") &&
    broken.every((b) => b.detected);
  const report = {
    version: 2,
    spec: basename(spec),
    passed,
    elapsedMs: Date.now() - started,
    playwrightInvocations,
    baseline,
    problems: [
      ...new Set(
        problems.map((p) =>
          p
            .replaceAll(dirname(spec) + "/", "")
            .replaceAll(dir + "/", "")
            .replaceAll(process.cwd() + "/", "")
        )
      ),
    ],
    notices: [...new Set(notices)],
    brokenDeployments: broken,
    actions: omitted,
    assertions,
    unverifiedAssertions: sites.slice(assertions.length).map((s) => ({
      source: s.source,
      location: location(s, spec),
      requirements: s.requirements,
    })),
  };
  await mkdir(dirname(out), { recursive: true });
  const temp = out + "." + randomUUID();
  try {
    await writeFile(temp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, out);
  } finally {
    await rm(temp, { force: true });
  }
  const summary = [
    `${passed ? "PASS" : "FAIL"}  ${basename(spec)}  ${baseline.filter((t) => t.status === "passed").length} clean test runs  ${report.elapsedMs}ms`,
    ...report.problems,
    ...report.notices,
    ...broken.map(
      (b) => "Known broken: " + b.url + " — " + (b.detected ? "detected" : "unverified")
    ),
    ...omitted.map(
      (a) => "Omit " + a.location + " " + a.source + " — " + a.outcome + " (" + a.test + ")"
    ),
    ...assertions.map(
      (s) =>
        s.requirements.join(" / ") +
        "\n  " +
        s.location +
        " " +
        s.source +
        " — assertion sensitivity: " +
        s.kind +
        " " +
        (s.sensitive ? "observed" : "unverified")
    ),
    ...report.unverifiedAssertions.map((s) => "Not checked: " + s.location + " " + s.source),
    out,
  ].join("\n");
  return { report, summary };
}
