import { Command, Option } from "commander";
import pkg from "../package.json" with { type: "json" };
import type { runCommand } from "./run-command.ts";
import type { remoteRunCommand, authCommand } from "./remote-command.ts";

export function createCli(
  overrides: {
    explore?: typeof import("./explore.ts").explore;
    draft?: typeof import("./draft-command.ts").draftCommand;
    run?: typeof runCommand;
    remoteRun?: typeof remoteRunCommand;
    auth?: typeof authCommand;
  } = {}
) {
  const cli = new Command()
    .name(Object.keys(pkg.bin)[0] ?? "open-qa")
    .description("open-qa CLI")
    .version(pkg.version)
    .exitOverride();
  const playwright = cli.command("playwright").description("Export and verify Playwright tests");
  playwright
    .command("export <run>")
    .description("Compile a fresh public web recording to a standalone spec")
    .option("--root <directory>", "QA directory containing runs", ".qa")
    .requiredOption("--out <directory>", "New directory for the spec and helpers")
    .addOption(
      new Option("--runtime <name>", "Local subscription for assertion writing")
        .choices(["claude-code", "codex"])
        .default("claude-code")
    )
    .action(async (run, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { exportPlaywright } = (await tsImport(
        "./playwright/export.ts",
        import.meta.url
      )) as typeof import("./playwright/export.ts");
      console.log(
        JSON.stringify(
          await exportPlaywright(run, {
            ...options,
            onNote: (step, note) => console.error(step + " — " + note),
          })
        )
      );
    });
  playwright
    .command("verify <spec>")
    .description(
      "Check clean runs, action omissions, known broken deployments and assertion sensitivity"
    )
    .option("--config <path>", "Playwright project configuration")
    .option(
      "--broken-url <url>",
      "Known broken deployment (repeatable)",
      (url: string, urls: string[]) => [...urls, url],
      [] as string[]
    )
    .option("--tsconfig <file>", "TypeScript configuration used for local import aliases")
    .option("--out <file>", "JSON report path (defaults to <spec>.verify.json)")
    .action(async (spec, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { verifyPlaywright } = (await tsImport(
        "./playwright/verify.ts",
        import.meta.url
      )) as typeof import("./playwright/verify.ts");
      const { report, summary } = await verifyPlaywright(spec, options);
      console.log(summary);
      process.exitCode = report.passed ? 0 : 1;
    });
  for (const name of ["validate", "lint"] as const) {
    const command = cli
      .command(`${name} [path]`)
      .description(
        name === "validate"
          ? "Parse and compile .qa flows without executing them"
          : "Check flow writing rules"
      )
      .option("--root <directory>", ".qa configuration directory");
    if (name === "lint") command.option("--strict", "Fail when lint warnings are found");
    command.action(async (path: string = ".qa", options: { root?: string; strict?: boolean }) => {
      try {
        const { tsImport } = await import("tsx/esm/api");
        const { checkFlows } = (await tsImport(
          "./flow-check.ts",
          import.meta.url
        )) as typeof import("./flow-check.ts");
        const result = await checkFlows(path, { ...options, lint: name === "lint" });
        for (const diagnostic of result.diagnostics) console.error(diagnostic);
        console.log(result.summary);
        process.exitCode = result.failed ? 1 : 0;
      } catch (error) {
        console.error(
          error instanceof Error && "code" in error && error.code === "ENOENT" && "path" in error
            ? `not found: ${error.path}`
            : error instanceof Error
              ? error.message
              : "Flow validation failed"
        );
        process.exitCode = 1;
      }
    });
  }
  cli
    .command("explore [charter]")
    .option("--charter <mission>", "Inline exploration mission")
    .option("--usd <amount>", "Metered dollar budget", Number)
    .option("--model <id>", "Model identifier")
    .option("--model-access <mode>", "login or env")
    .description("Explore a web target using a YAML charter and save findings")
    .option("--root <directory>", "QA configuration directory")
    .option("--target <name>", "Configured target")
    .option("--persona <name>", "Built-in or project persona")
    .option("--minutes <n>", "Wall-clock budget in minutes", Number)
    .option("--steps <n>", "Maximum agent tool calls", Number)
    .action(async (file, options) => {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.on("SIGINT", cancel);
      process.on("SIGTERM", cancel);
      process.on("SIGHUP", cancel);
      try {
        const explore = overrides.explore ?? (await commands()).explore;
        const report = await explore(file, { ...options, signal: controller.signal });
        console.log(JSON.stringify(report));
        if (report.stop === "canceled") process.exitCode = 1;
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
        process.off("SIGHUP", cancel);
      }
    });
  cli
    .command("finding <run>")
    .description("Draft a local issue, regression flow or PR description from run evidence")
    .option("--root <directory>", "QA directory containing runs", ".qa")
    .option("--finding <index>", "One-based finding index from the run's CTRF report")
    .option("--step <id>", "Failed step ID")
    .option("--actor <name>", "Actor for the failed step")
    .option(
      "--reproduce <instructions...>",
      "Override reproduction with one quoted argument per step"
    )
    .option("--expected <text>", "Override the expected result")
    .addOption(
      new Option("--format <format>", "Draft format")
        .choices(["issue", "flow", "pr"])
        .default("issue")
    )
    .option("--screenshots", "Include reviewed local screenshot references (unmasked pixels)")
    .option("--issue-url <url>", "Link a previously opened issue in this draft")
    .option("--artifact-base <url>", "HTTPS base for already shared QA artifacts")
    .option("--github <owner/repository>", "Preview, then confirm opening a GitHub issue")
    .action(async (run, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { findingCommand } = (await tsImport(
        "./finding-command.ts",
        import.meta.url
      )) as typeof import("./finding-command.ts");
      await findingCommand(run, options);
    });
  cli
    .command("draft")
    .description("Generate a flow draft from a QA finding or issue acceptance criteria")
    .addOption(
      new Option("--finding <id>", "Export regression YAML for finding:<run>:<index>").conflicts([
        "issue",
        "model",
        "repo",
        "suite",
        "timeout",
        "screenshots",
      ])
    )
    .option("--issue <number>", "GitHub issue number")
    .option("--model <model>", "Draft model identifier (overrides project defaults)")
    .option("--root <directory>", "QA directory containing qa.md", ".qa")
    .option("--suite <directory>", "Existing suite path relative to root", ".")
    .option("--repo <owner/name>", "GitHub repository (gh defaults to current repository)")
    .option("--no-screenshots", "Omit local stage page screenshots")
    .option(
      "--timeout <milliseconds>",
      "Input/model deadline for all attempts; publication gets a separate 30 seconds",
      "600000"
    )
    .action(async (options) => {
      const { tsImport } = await import("tsx/esm/api");
      if (options.finding) {
        const match = /^finding:([a-zA-Z0-9][a-zA-Z0-9_-]{0,127}):([1-9]\d*)$/.exec(
          options.finding
        );
        if (!match) throw new Error("Expected finding:<run>:<index>");
        const { findingCommand } = (await tsImport(
          "./finding-command.ts",
          import.meta.url
        )) as typeof import("./finding-command.ts");
        await findingCommand(match[1], { root: options.root, finding: match[2], format: "flow" });
        return;
      }
      if (!options.issue) throw new Error("Issue drafts require --issue");
      const command =
        overrides.draft ??
        (
          (await tsImport(
            "./draft-command.ts",
            import.meta.url
          )) as typeof import("./draft-command.ts")
        ).draftCommand;
      process.exitCode = await command(options);
    });
  cli
    .command("run <path>")
    .option("--record-playwright", "Record a fresh single-page scenario for Playwright export")
    .option("--run-context <file>", "JSON with CI, build and traceability references")
    .option("--accept-estimate", "Accept historical cost estimates above confirmation thresholds")
    .description("Run a flow or suite directory")
    .option("--root <directory>", ".qa configuration directory")
    .option("--target <name>", "Target from config.yaml", "local")
    .option("--model <model>", "Local QA model identifier")
    .option("--runtime <runtime>", "Agent runtime (claude-code|codex)")
    .option("--model-access <mode>", "Local login/env (default login) or remote personal/team")
    .option("--agent-at <placement>", "Agent placement (host|stage); CLI defaults to host")
    .option("--remote", "Queue a published flow ID on qa-server")
    .option("--server <url>", "QA server URL")
    .option("--project <id>", "QA project ID")
    .option("--idempotency-key <key>", "Reuse this key when retrying a remote submission")
    .option("--executor <placement>", "Stage placement (local-host|e2b)", "local-host")
    .option("--headed", "Show the browser")
    .option(
      "--replay <mode>",
      "Disable reading cached steps (off); successful agent steps still update the cache"
    )
    .option("--level <level>", "Override every step to pixel")
    .option("--persona <name>", "Override every user actor persona")
    .option("--tag <tag>", "Select flows containing this tag")
    .option("--retries <count>", "Retry a failed flow (0 or 1)", "1")
    .option("--repeat <count>", "Repeat one flow in fresh stages and leases (1-100)")
    .option("--dependent-trials", "Record shared conditions that make repeat trials dependent")
    .action(async (path, options) => {
      if (options.remote) {
        if (options.model) throw new Error("--model requires local execution");
        if (options.repeat !== undefined)
          throw new Error("--repeat requires local execution; --remote only queues a batch");
        if (options.executor !== "local-host")
          throw new Error("--executor cannot be combined with --remote");
        const remoteRun = overrides.remoteRun ?? (await commands()).remoteRunCommand;
        process.exitCode = await remoteRun(path, { ...options, retries: Number(options.retries) });
        return;
      }
      const { runCommand } = await commands();
      process.exitCode = await (overrides.run ?? runCommand)(path, {
        ...options,
        retries: Number(options.retries),
        ...(options.repeat !== undefined ? { repeat: Number(options.repeat) } : {}),
        ...(options.dependentTrials && { dependentTrials: true }),
      });
    });
  cli
    .command("setup")
    .description("Install Chromium and create a private local QA environment")
    .option("--root <directory>", ".qa configuration directory")
    .option("--env-file <file>", "Import an existing QA credential inventory into a new .env.local")
    .action(async (options) => {
      process.exitCode = await (await commands()).setupCommand(options);
    });
  cli
    .command("doctor")
    .description("Check runtime, subscription, browser, target and configured accounts")
    .option("--save", "Save a safe diagnostic summary for Studio")
    .option("--root <directory>", ".qa configuration directory")
    .option("--target <name>", "Target from config.yaml", "local")
    .action(async (options) => {
      process.exitCode = await (await commands()).doctorCommand(options);
    });
  cli
    .command("export <id>")
    .description("Export a QA execution or batch as CTRF JSON")
    .addOption(new Option("--format <format>", "Result format").choices(["ctrf"]).default("ctrf"))
    .option("--batch", "Select a batch ID instead of a run ID")
    .option("--root <directory>", ".qa directory for local runs")
    .option("--postgres", "Read from QA_DATABASE_URL instead of local runs")
    .option("--project <id>", "Project ID (required for PostgreSQL, or use QA_PROJECT_ID)")
    .action(async (id, options) => {
      process.exitCode = await (await commands()).exportCommand(id, options);
    });
  cli
    .command("open <run>")
    .description("Open a run report or its directory while the report is pending")
    .option("--root <directory>", ".qa configuration directory")
    .action(async (id, options) => {
      process.exitCode = await (await commands()).openCommand(id, options);
    });
  cli
    .command("watch <run>")
    .description("Stream run events and print the private E2B screen URL while active")
    .option("--root <directory>", ".qa configuration directory")
    .option("--remote", "Watch a qa-server run")
    .option("--server <url>", "QA server URL")
    .option("--project <id>", "QA project ID")
    .option("--after <sequence>", "Resume after this event sequence", "0")
    .action(async (id, options) => {
      process.exitCode = await (await commands()).watchCommand(id, options);
    });
  cli
    .command("demo-data <directory>")
    .description("Create synthetic Studio demo runs without models or cloud calls")
    .action(async (directory: string) => {
      await (await commands()).demoCommand(directory);
    });
  cli
    .command("studio")
    .description("Open the local QA Studio")
    .option("--root <directory>", ".qa configuration directory")
    .option("--port <port>", "Loopback port (automatically selected by default)")
    .option("--allow-run", "Allow confirmed local flow runs for this launcher session")
    .option("--ready-timeout <milliseconds>", "Ready handshake timeout", "30000")
    .option("--no-open", "Print the URL without opening a browser (default)")
    .action(async (options) => {
      const { studioCommand } = await import("./studio-command.ts");
      process.exitCode = await studioCommand(options);
    });
  const auth = cli.command("auth").description("Manage personal remote model credentials");
  for (const action of ["connect", "status", "revoke"] as const) {
    auth
      .command(action === "status" ? "status" : `${action} <kind>`)
      .option("--server <url>", "QA server URL")
      .option("--project <id>", "QA project ID")
      .option("--runtime <runtime>", "Credential runtime (claude-code|pi)")
      .option("--expires-at <timestamp>", "Credential expiry in ISO format")
      .action(async (...args: unknown[]) => {
        const kind = action === "status" ? undefined : (args[0] as string);
        const options = args[action === "status" ? 0 : 1] as {
          server?: string;
          project?: string;
          runtime?: string;
          expiresAt?: string;
        };
        const runAuth = overrides.auth ?? (await commands()).authCommand;
        process.exitCode = await runAuth(action, kind, options);
      });
  }
  const quarantine = cli.command("quarantine").description("Manage PostgreSQL flow quarantine");
  for (const action of ["list", "release"] as const) {
    const command = quarantine
      .command(action === "release" ? "release <flow>" : "list")
      .option("--root <directory>", ".qa configuration directory")
      .option("--project <id>", "QA project ID (or QA_PROJECT_ID)");
    if (action === "list") command.option("--flow <key>", "Show audit decisions for a flow");
    else
      command
        .option("--generation <number>", "Quarantine generation to release")
        .option("--reason <text>", "Optional note for the release audit")
        .option("--group <id>", "Trial group providing release evidence");
    command.action(async (...args: unknown[]) => {
      const { tsImport } = await import("tsx/esm/api");
      const { quarantineCommand } = (await tsImport(
        "./quarantine-command.ts",
        import.meta.url
      )) as typeof import("./quarantine-command.ts");
      process.exitCode = await quarantineCommand(
        action,
        action === "release" ? String(args[0]) : undefined,
        args[action === "release" ? 1 : 0] as Parameters<typeof quarantineCommand>[2]
      );
    });
  }
  const trial = cli.command("trial").description("Read the immutable repeat history");
  for (const action of ["list", "show"] as const) {
    trial
      .command(action === "show" ? "show <group>" : "list")
      .option("--root <directory>", ".qa configuration directory")
      .option("--project <id>", "QA project ID")
      .option("--postgres", "Read QA PostgreSQL")
      .option("--flow <key>", "Filter groups by flow")
      .action(async (...args: unknown[]) => {
        const { tsImport } = await import("tsx/esm/api");
        const { trialCommand } = (await tsImport(
          "./audit-command.ts",
          import.meta.url
        )) as typeof import("./audit-command.ts");
        process.exitCode = await trialCommand(
          action === "show" ? String(args[0]) : undefined,
          args[action === "show" ? 1 : 0] as Parameters<typeof trialCommand>[1]
        );
      });
  }
  cli
    .command("judge")
    .description("Review recorded judge evidence")
    .command("review <attempt> <event-seq>")
    .option("--root <directory>", ".qa configuration directory")
    .option("--project <id>", "QA project ID")
    .option("--postgres", "Use QA PostgreSQL")
    .option("--verdict <verdict>", "Human verdict (passed, failed, inconclusive)")
    .option("--reason <text>", "Reason for the human verdict")
    .action(async (attempt, seq, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { judgeReviewCommand } = (await tsImport(
        "./audit-command.ts",
        import.meta.url
      )) as typeof import("./audit-command.ts");
      process.exitCode = await judgeReviewCommand(attempt, seq, options);
    });
  for (const action of ["accept", "retire"] as const) {
    const command = cli
      .command(action === "accept" ? "accept [flow]" : "retire <flow>")
      .description(
        action === "accept"
          ? "Make a reviewed flow active after watching its first run"
          : "Retire an active or quarantined flow so it never runs again"
      )
      .option("--root <directory>", ".qa configuration directory")
      .option("--project <id>", "QA project ID (or QA_PROJECT_ID)")
      .option("--by <name>", "Name recorded with the decision (default: OS user)");
    if (action === "accept")
      command
        .option(
          "--baseline <directory>",
          "Adopt existing flows without a lifecycle state as active, once"
        )
        .option("--yes", "Skip confirmation for --baseline; accepting one flow always asks");
    else command.option("--yes", "Skip confirmation");
    command.action(async (flow: string | undefined, options: Record<string, unknown>) => {
      const { tsImport } = await import("tsx/esm/api");
      const { lifecycleCommand } = (await tsImport(
        "./lifecycle-command.ts",
        import.meta.url
      )) as typeof import("./lifecycle-command.ts");
      process.exitCode = await lifecycleCommand(action, flow, options);
    });
  }
  const cache = cli.command("cache").description("Review healed replay cache versions");
  for (const action of ["pending", "approve", "reject", "serve"] as const) {
    const command = cache
      .command(action === "approve" || action === "reject" ? `${action} <id>` : action)
      .option("--root <directory>", ".qa cache directory");
    if (action === "serve") command.option("--port <port>", "Loopback API port");
    command.action(async (...args: unknown[]) => {
      const { tsImport } = await import("tsx/esm/api");
      const { cacheCommand } = (await tsImport(
        "./cache-command.ts",
        import.meta.url
      )) as typeof import("./cache-command.ts");
      const options = args[action === "approve" || action === "reject" ? 1 : 0] as {
        root?: string;
        port?: string;
      };
      process.exitCode = await cacheCommand(action, {
        ...options,
        ...((action === "approve" || action === "reject") && { id: String(args[0]) }),
      });
    });
  }
  cli
    .command("classify <run> <category>")
    .description("Record a human failure classification with an audit reason")
    .requiredOption("--reason <reason>", "Reason for correcting the classification")
    .option("--root <directory>", ".qa directory")
    .option("--remote", "Correct a remote run")
    .option("--taxonomy-version <version>", "Require this active taxonomy version")
    .option("--server <url>", "QA server URL")
    .option("--project <id>", "QA project ID")
    .action(async (run, category, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { classifyCommand } = (await tsImport(
        "./classification-command.ts",
        import.meta.url
      )) as typeof import("./classification-command.ts");
      process.exitCode = await classifyCommand(run, category, options);
    });
  cli
    .command("classification-eval <labels>")
    .description("Evaluate original predictions against independently labeled runs")
    .option("--root <directory>", ".qa directory")
    .option("--project <id>", "QA project ID")
    .action(async (labels, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { classificationEvalCommand } = (await tsImport(
        "./classification-command.ts",
        import.meta.url
      )) as typeof import("./classification-command.ts");
      process.exitCode = await classificationEvalCommand(labels, options);
    });
  cli
    .command("classification-import <labels>")
    .description("Import versioned human labels for local runs")
    .option("--root <directory>", ".qa directory")
    .option("--project <id>", "QA project ID")
    .action(async (labels, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { classificationImportCommand } = (await tsImport(
        "./classification-command.ts",
        import.meta.url
      )) as typeof import("./classification-command.ts");
      process.exitCode = await classificationImportCommand(labels, options);
    });
  cli
    .command("classification-show <run>")
    .description("Export the failure classification and its audit history as JSON")
    .option("--root <directory>", ".qa directory")
    .option("--remote", "Read a remote run")
    .option("--server <url>", "QA server URL")
    .option("--project <id>", "QA project ID")
    .action(async (run, options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { classificationShowCommand } = (await tsImport(
        "./classification-command.ts",
        import.meta.url
      )) as typeof import("./classification-command.ts");
      process.exitCode = await classificationShowCommand(run, options);
    });
  cli
    .command("sandboxes")
    .description("Manage QA-owned E2B sandboxes")
    .command("prune")
    .description("Terminate QA sandboxes for confirmed finished runs in this project")
    .option("--root <directory>", ".qa configuration directory")
    .option("--dry-run", "List cleanup counts without terminating sandboxes")
    .action(async (options) => {
      const { tsImport } = await import("tsx/esm/api");
      const { sandboxesPruneCommand } = (await tsImport(
        "./sandboxes-command.ts",
        import.meta.url
      )) as typeof import("./sandboxes-command.ts");
      process.exitCode = await sandboxesPruneCommand(options);
    });
  return cli;
}
async function commands() {
  const { tsImport } = await import("tsx/esm/api");
  return (await tsImport("./commands.ts", import.meta.url)) as typeof import("./commands.ts");
}
