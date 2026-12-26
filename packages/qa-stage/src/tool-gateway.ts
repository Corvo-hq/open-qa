import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import sharp from "sharp";
import { cacheContainsPrivateData, type Clock, type SecretRedactor } from "@corvo/qa-engine";
import {
  findingInputSchema,
  actionTargetSchema,
  blackboardToolNames,
  flowToolNames,
  observationToolNames,
  idSchema,
  jsonObjectSchema,
  toolResultSchema,
  type CaptureEvidenceRequest,
  type CaptureEvidenceResponse,
  type JsonObject,
  type SetStepRequest,
  type FireRequest,
  type FireResponse,
  type ReplayRequest,
  type ReplayResponse,
  replaySecretsAllowed,
  hasReplaySecretReference,
  MAX_ASSESSMENT_IMAGE_BYTES,
} from "@corvo/qa-engine/protocol";
import type { ActorEventInput, ActorSession, RegisterTools } from "./mcp";
import { StageError, type DriverContext, type StageDrivers } from "./drivers";
import { blackboardTools } from "./blackboard-tools";
import { flowTools } from "./flow-tools";
import { observationTools } from "./observation-tools";
import type {
  GatewayResult,
  SurfaceAdapter,
  ToolCommand,
  ToolContext,
  ToolOutput,
  ViewDriver,
  ViewObservation,
} from "./surface-adapter";
import { createToolSecrets } from "./tool-secrets";
import {
  fitsJson,
  MAX_TOOL_NAME_CHARS,
  MAX_TOOL_IMAGE_CHARS,
  MAX_VIEW_QUEUE_DEPTH,
} from "./tool-limits";

type StageDriversExpect = StageDrivers["expect"];

const builtinTools = new Set<string>([
  ...observationToolNames,
  ...flowToolNames,
  ...blackboardToolNames,
]);
// Tools whose effect belongs to the actor's current step: the conductor reads them per step.
const builtinStepTools = new Set<string>([...flowToolNames, ...blackboardToolNames]);

function boundedArgs(raw: unknown): JsonObject | undefined {
  if (!fitsJson(raw)) return undefined;
  try {
    const parsed = jsonObjectSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export interface ToolGatewayOptions {
  exploreSteps?: number;
  surfaces?: readonly SurfaceAdapter[];
  secrets?: Readonly<Record<string, string>>;
  permissions?: Readonly<Record<string, readonly string[]>>;
  currentStep?: (actor: string) => string | undefined;
  redactor?: SecretRedactor;
}
interface RegisteredCommand extends Omit<ToolCommand, "execute"> {
  execute(args: JsonObject, context: ToolContext): Promise<ToolOutput>;
}
class ToolFailure extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}
const imageSchema = z.strictObject({
  data: z.string().max(MAX_TOOL_IMAGE_CHARS),
  mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
});
const outputSchema = z.strictObject({
  data: jsonObjectSchema.refine((value) => fitsJson(value), "Tool data is too large"),
  evidence: jsonObjectSchema
    .refine((value) => fitsJson(value, 1024 * 1024), "Tool evidence is too large")
    .optional(),
  image: imageSchema.optional(),
  target: actionTargetSchema.optional(),
  error: z.strictObject({ code: idSchema, message: z.string() }).optional(),
});
const observationSchema = z.object({
  pagePathHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  takeNavigationNotice: z
    .custom<() => string | undefined>((fn) => typeof fn === "function")
    .optional(),
  shot: idSchema.max(1024),
  shotMasked: z.boolean().optional(),
  thumbnail: z.instanceof(Uint8Array),
  fingerprint: z.string(),
  pixels: z.instanceof(Uint8Array).optional(),
});

// Mask the entire observation first so a boundary cannot expose part of a known secret.
function boundedEvidenceText(text: string): string {
  if (text.length <= 16000) return text;
  const marker = "\n[...truncated...]\n";
  const head = Math.floor((16000 - marker.length) / 2);
  return text.slice(0, head) + marker + text.slice(-(16000 - marker.length - head));
}

export class ToolGateway {
  // Conductor-only observations use the same ownership and per-view queue, without
  // actor permissions/level restrictions or actor action accounting.
  async captureEvidence(
    request: CaptureEvidenceRequest,
    context: DriverContext
  ): Promise<CaptureEvidenceResponse> {
    if (this.steps.get(request.actor)?.step !== request.step)
      throw new StageError(409, "step_mismatch", "Evidence requires the actor's active step");
    const views: CaptureEvidenceResponse["views"] = [];
    const screenshots: NonNullable<CaptureEvidenceResponse["screenshots"]> = [];
    for (const entry of this.listViews(request.actor)) {
      const view = String(entry.view);
      if ((this.queues.get(view)?.depth ?? 0) >= MAX_VIEW_QUEUE_DEPTH)
        throw new StageError(429, "queue_full", "Evidence queue is full");
      views.push(
        await this.enqueue([view], async () => {
          context.signal.throwIfAborted();
          if (this.steps.get(request.actor)?.step !== request.step)
            throw new StageError(409, "step_mismatch", "Evidence requires the actor's active step");
          const driver = this.viewDriver(view, request.actor);
          const toolContext = {
            actor: request.actor,
            step: request.step,
            view,
            signal: context.signal,
          };
          try {
            const rawText = await driver.text(view, toolContext);
            const rawSnapshot = await driver.snapshot(view, toolContext);
            const observation = observationSchema.parse(await driver.observe(view, toolContext));
            if (request.screenshots) {
              const shot = this.masking.redactText(observation.shot);
              const entry = {
                view,
                shot,
                ...(observation.shotMasked !== undefined && { shotMasked: observation.shotMasked }),
                phase: request.phase ?? ("after" as const),
              };
              try {
                if (!observation.pixels) throw new Error("No pixels");
                const { data, info } = await sharp(observation.pixels, {
                  limitInputPixels: 40_000_000,
                })
                  .rotate()
                  .resize(1280, 1280, { fit: "inside", withoutEnlargement: true })
                  .flatten({ background: "white" })
                  .jpeg({ quality: 70 })
                  .toBuffer({ resolveWithObject: true });
                if (data.length > MAX_ASSESSMENT_IMAGE_BYTES)
                  screenshots.push({ ...entry, omitted: "compressed image exceeds 128 KiB" });
                else
                  screenshots.push({
                    ...entry,
                    image: {
                      data: data.toString("base64"),
                      mimeType: "image/jpeg",
                      width: info.width,
                      height: info.height,
                    },
                  });
              } catch {
                screenshots.push({
                  ...entry,
                  omitted: "image unavailable or could not be decoded",
                });
              }
            }
            return {
              view,
              text: boundedEvidenceText(this.masking.redactText(rawText)),
              snapshot: boundedEvidenceText(this.masking.redactText(rawSnapshot)),
              shot: this.masking.redactText(observation.shot),
              ...(observation.shotMasked !== undefined && { shotMasked: observation.shotMasked }),
              truncated: rawText.length > 16000 || rawSnapshot.length > 16000,
              unavailable: false,
            };
          } catch {
            if (request.screenshots)
              screenshots.push({
                view,
                phase: request.phase ?? "after",
                omitted: "view observation unavailable",
              });
            return { view, truncated: false, unavailable: true };
          }
        })
      );
    }
    return { views, ...(request.screenshots && { screenshots }) };
  }

  private readonly steps = new Map<string, SetStepRequest>();
  setStep(request: SetStepRequest): SetStepRequest {
    const previous = this.steps.get(request.actor);
    if (previous?.step !== request.step || previous?.barrier !== request.barrier)
      this.armed.delete(request.actor);
    this.steps.set(request.actor, { ...request });
    return { ...request };
  }
  private readonly armed = new Map<
    string,
    {
      barrier: string;
      step: string;
      tool: string;
      args: JsonObject;
      replay?: ToolContext["replay"];
      consumed: boolean;
    }
  >();
  private exploreCalls = 0;
  private reservedReports = 2;
  private readonly commands = new Map<string, RegisteredCommand>();
  private readonly queues = new Map<string, { tail: Promise<void>; depth: number }>();
  private readonly masking;
  private readonly surfaces;

  constructor(
    private readonly options: ToolGatewayOptions & { clock: Clock; tokens?: readonly string[] }
  ) {
    this.masking = createToolSecrets(options.secrets ?? {}, options.tokens ?? [], options.redactor);
    this.surfaces = options.surfaces ?? [];
    for (const command of [
      ...observationTools(
        (actor) => this.listViews(actor),
        (view, actor) => this.viewDriver(view, actor)
      ),
      ...flowTools(),
      ...blackboardTools(),
    ])
      this.register(command);
    this.register({
      name: "arm",
      description:
        "Save the final tool call for the current together step without executing it. Stop after arming; the conductor fires every participant together.",
      scope: "actor",
      inputSchema: z.strictObject({
        tool: idSchema.describe(
          "The bare command name, such as web_click, without any mcp__ prefix"
        ),
        args: jsonObjectSchema,
      }),
      execute: async (args, context) => {
        const current = this.steps.get(context.actor);
        if (!current?.barrier || !current.step)
          throw new ToolFailure("no_barrier", "No active together step");
        if (this.armed.has(context.actor))
          throw new ToolFailure("already_armed", "Actor has already armed this step");
        const tool = args.tool as string;
        // MCP clients list stage commands as mcp__qa__<name> (Codex: mcp__qa.<name>); arm takes the bare name.
        const bare = /^mcp__qa(?:__|\.)(.+)$/.exec(tool)?.[1];
        if (
          bare !== undefined &&
          this.commands.has(bare) &&
          !builtinTools.has(bare) &&
          this.allowed(context.actor, bare)
        )
          throw new ToolFailure(
            "invalid_command",
            `Arm takes the bare command name: use "${bare}"`
          );
        if (builtinTools.has(tool))
          throw new ToolFailure("invalid_command", "Only surface commands may be armed");
        const prepared = this.prepare(
          {
            actor: context.actor,
            emit: context.emit!,
            signal: context.signal,
            replay: context.replay,
          },
          tool,
          args.args as JsonObject
        );
        const target = await prepared.command.captureTarget?.(
          prepared.parsed.data,
          prepared.context
        );
        this.armed.set(context.actor, {
          barrier: current.barrier,
          step: current.step,
          tool,
          args: structuredClone(args.args as JsonObject),
          replay: context.replay,
          consumed: false,
        });
        context.emit!({ kind: "armed", barrier: current.barrier, step: current.step, tool });
        return { data: { status: "armed", barrier: current.barrier }, ...(target && { target }) };
      },
    });
    if (options.exploreSteps)
      this.register({
        name: "report_finding",
        description:
          "Record an observed product issue with reproduction steps. Current replay, screenshot and nearby diagnostics are attached automatically.",
        scope: "view",
        inputSchema: findingInputSchema,
        execute: async () => ({ data: { recorded: true } }),
      });
    for (const surface of this.surfaces)
      for (const command of surface.tools) this.register(command);
  }

  register<Input extends JsonObject>(command: ToolCommand<Input>): void {
    if (
      command.name.length > MAX_TOOL_NAME_CHARS ||
      (command.name !== "arm" && !/^[a-zA-Z0-9-]+_[a-zA-Z0-9_-]+$/.test(command.name)) ||
      this.commands.has(command.name)
    )
      throw new Error("Invalid or duplicate tool name");
    this.commands.set(command.name, {
      ...command,
      // Dispatch has already parsed the resolved input, including any transforms.
      execute: (args, context) => command.execute(args as Input, context),
      ...(command.captureTarget && {
        captureTarget: (args: JsonObject, context: ToolContext) =>
          command.captureTarget!(args as Input, context),
      }),
    });
  }

  readonly registerTools: RegisterTools = (server: McpServer, session: ActorSession) => {
    server.server.registerCapabilities({ tools: {} });
    server.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [...this.commands.values()]
        .filter((command) => this.allowed(session.actor, command.name))
        .map((command) => ({
          name: command.name,
          description: command.description,
          inputSchema: z.toJSONSchema(command.inputSchema, { target: "draft-7", io: "input" }),
        })),
    }));
    // Own dispatch so invalid and unknown calls are audited before the SDK can reject them.
    server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const result = await this.call(
        { ...session, signal: extra.signal },
        request.params.name,
        request.params.arguments ?? {}
      );
      const { image, ...summary } = result;
      return {
        isError: !result.ok,
        content: [
          { type: "text" as const, text: JSON.stringify(summary) },
          ...(image ? [{ type: "image" as const, ...image }] : []),
        ],
      };
    });
  };

  async call(session: ActorSession, name: string, raw: unknown): Promise<GatewayResult> {
    if (
      this.options.exploreSteps !== undefined &&
      ++this.exploreCalls > this.options.exploreSteps &&
      (name !== "report_finding" || this.reservedReports-- <= 0)
    )
      return {
        ok: false,
        ms: 0,
        error: { code: "budget", message: "Exploration step budget exhausted" },
      };
    const started = this.options.clock.now();
    const args = boundedArgs(raw);
    const command = this.commands.get(name);
    if (
      name === "arm" &&
      args &&
      typeof args.tool === "string" &&
      args.args &&
      typeof args.args === "object" &&
      !Array.isArray(args.args)
    ) {
      const view = idSchema.safeParse(args.args.view);
      if (view.success) {
        try {
          this.viewDriver(view.data, session.actor);
        } catch {
          return this.dispatch(session, name, args, started);
        }
        if ((this.queues.get(view.data)?.depth ?? 0) >= MAX_VIEW_QUEUE_DEPTH)
          return this.dispatch(
            session,
            name,
            args,
            started,
            new ToolFailure("queue_full", "View queue is full")
          );
        return this.enqueue([view.data], () => this.dispatch(session, name, args, started));
      }
    }
    if (
      args &&
      name.length <= MAX_TOOL_NAME_CHARS &&
      command?.scope === "view" &&
      this.allowed(session.actor, name)
    ) {
      const view = idSchema.safeParse(args.view);
      if (view.success) {
        // Reject foreign views before they can join or probe the owner's queue.
        try {
          this.viewDriver(view.data, session.actor);
          for (const key of command.viewArgs ?? [])
            this.viewDriver(idSchema.parse(args[key]), session.actor);
        } catch {
          return this.dispatch(session, name, args, started);
        }
        const views = [
          ...new Set([
            view.data,
            ...(command.viewArgs ?? []).map((key) => idSchema.parse(args[key])),
          ]),
        ];
        if (views.some((id) => (this.queues.get(id)?.depth ?? 0) >= MAX_VIEW_QUEUE_DEPTH))
          return this.dispatch(
            session,
            name,
            args,
            started,
            new ToolFailure("queue_full", "View queue is full")
          );
        return this.enqueue(views, () => this.dispatch(session, name, args, started));
      }
    }
    return this.dispatch(session, name, args, started);
  }

  private async dispatch(
    session: ActorSession,
    name: string,
    args: JsonObject | undefined,
    started: number,
    failure?: ToolFailure,
    firing?: { ready(): Promise<void>; started(): void; failed(error: unknown): void }
  ): Promise<GatewayResult> {
    const maskedArgs = args ? this.masking.redact(args) : {};
    const auditArgs = fitsJson(maskedArgs) ? maskedArgs : {};
    let context: ToolContext = {
      actor: session.actor,
      signal: session.signal,
      emit: session.emit,
      replay: session.replay,
    };
    let before: ViewObservation | undefined;
    let after: ViewObservation | undefined;
    let output: ToolOutput | undefined;
    let result: GatewayResult;
    try {
      if (!args || name.length > MAX_TOOL_NAME_CHARS)
        throw new ToolFailure("invalid_input", "Tool arguments or name exceed the allowed limits");
      if (failure) throw failure;
      session.signal?.throwIfAborted();
      const prepared = this.prepare(session, name, args);
      const { command, parsed, driver } = prepared;
      context = prepared.context;
      if (!firing && !builtinTools.has(name) && this.armed.has(session.actor))
        throw new ToolFailure("already_armed", "The final action is already armed");
      if (driver) before = observationSchema.parse(await driver.observe(context.view!, context));
      if (firing) {
        await firing.ready();
        session.signal?.throwIfAborted();
        firing.started();
      }
      try {
        if (
          context.recordPlaywright &&
          name === "step_done" &&
          typeof parsed.data.mismatch !== "string"
        )
          throw new ToolFailure(
            "invalid_input",
            "step_done requires mismatch (empty string if none)"
          );
        const candidate = outputSchema.parse(await command.execute(parsed.data, context));
        if (context.recordPlaywright && name === "step_done") {
          const [entry] = this.listViews(context.actor);
          if (!entry) throw new ToolFailure("missing_view", "Cannot record the end of the step");
          const view = String(entry.view);
          const snapshot = await this.viewDriver(view, context.actor).snapshot(view, {
            ...context,
            view,
          });
          candidate.evidence = { snapshot, ...(entry.viewport && { viewport: entry.viewport }) };
        }
        candidate.data = this.masking.redact(candidate.data);
        if (candidate.evidence) {
          candidate.evidence = this.masking.redact(candidate.evidence);
          if (!fitsJson(candidate.evidence, 1024 * 1024))
            throw new Error("Tool evidence is too large");
        }
        if (candidate.target?.layer === "semantic") {
          for (const key of ["ref", "role", "name", "label"] as const) {
            const value = candidate.target[key];
            if (value !== undefined) candidate.target[key] = this.masking.redactText(value);
          }
        }
        if (!fitsJson({ data: candidate.data, target: candidate.target, error: candidate.error }))
          throw new Error("Tool output is too large");
        output = candidate;
      } finally {
        if (driver) {
          try {
            after = observationSchema.parse(await driver.observe(context.view!, context));
          } catch (error) {
            if (output && error instanceof StageError && error.code === "url_forbidden")
              output.error = { code: error.code, message: error.message };
            // A failed screenshot must not invite the agent to repeat a completed
            // mutation, or replace the command's more useful classified error.
            if (output && !output.error)
              output.data = { ...output.data, observationError: "observation_unavailable" };
          }
        }
      }
      if (output?.error) throw new ToolFailure(output.error.code, output.error.message);
      result = {
        ok: true,
        data: output!.data,
        ms: this.options.clock.now() - started,
        ...(before && after ? { changed: this.changed(before, after) } : {}),
        ...(after
          ? {
              shot: after.shot,
              ...(after.shotMasked !== undefined && { shotMasked: after.shotMasked }),
            }
          : {}),
        ...(output?.image ? { image: output.image, imageMasked: output.data.masked === true } : {}),
      };
    } catch (error) {
      firing?.failed(error);
      result = {
        ...(output?.image ? { image: output.image, imageMasked: output.data.masked === true } : {}),
        ok: false,
        error:
          error instanceof ToolFailure ||
          (error instanceof StageError && error.code === "url_forbidden")
            ? { code: error.code, message: error.message }
            : { code: "tool_failed", message: "Tool execution failed" },
        ms: this.options.clock.now() - started,
        ...(after
          ? {
              shot: after.shot,
              ...(after.shotMasked !== undefined && { shotMasked: after.shotMasked }),
            }
          : {}),
      };
    }
    const { image, ...summary } = result;
    const redact = this.masking.redactText;
    const safeResult = toolResultSchema.parse({
      ...summary,
      ...(summary.ok
        ? { data: summary.data }
        : { error: { code: redact(summary.error.code), message: redact(summary.error.message) } }),
      ...(summary.shot ? { shot: redact(summary.shot) } : {}),
    });
    const target = output?.target;
    const event: ActorEventInput = {
      kind: "action",
      tool: redact(name || "invalid_tool").slice(0, MAX_TOOL_NAME_CHARS),
      args: auditArgs,
      ok: safeResult.ok,
      ms: safeResult.ms,
      ...(context.view ? { view: redact(context.view) } : {}),
      ...(context.step ? { step: redact(context.step) } : {}),
      ...(before ? { beforeShot: redact(before.shot) } : {}),
      ...(safeResult.shot ? { shot: safeResult.shot } : {}),
      ...(before?.shotMasked !== undefined && { beforeShotMasked: before.shotMasked }),
      ...(after?.shotMasked !== undefined && { shotMasked: after.shotMasked }),
      ...(safeResult.ok && safeResult.changed !== undefined ? { changed: safeResult.changed } : {}),
      ...(!safeResult.ok ? { error: safeResult.error.message } : {}),
      ...(target ? { target } : {}),
      ...(output?.evidence ? { data: output.evidence } : {}),
      ...(name === "report_finding" &&
        before?.pagePathHash && { data: { pagePathHash: before.pagePathHash } }),
    };
    session.emit(event);
    if (safeResult.ok && !session.replay) {
      const notice = (after ?? before)?.takeNavigationNotice?.();
      if (notice) safeResult.data.navigationNotice = redact(notice);
    }
    if (safeResult.ok && this.options.exploreSteps !== undefined)
      safeResult.data.remainingSteps = Math.max(0, this.options.exploreSteps - this.exploreCalls);
    return { ...safeResult, ...(image ? { image } : {}) };
  }

  private prepare(session: ActorSession, name: string, args: JsonObject) {
    const command = this.commands.get(name);
    if (!command || !this.allowed(session.actor, name))
      throw new ToolFailure("forbidden", "Tool is not available to this actor");
    let context: ToolContext = {
      actor: session.actor,
      signal: session.signal,
      emit: session.emit,
      replay: session.replay,
    };
    let driver: ViewDriver | undefined;
    if (command.scope === "view") {
      const view = idSchema.safeParse(args.view);
      if (!view.success) throw new ToolFailure("invalid_input", "A view is required");
      context = { ...context, view: view.data };
      // Recheck ownership after queue wait; view identity cannot be transformed.
      driver = this.viewDriver(view.data, session.actor);
      if (
        driver.list().some((entry) => entry.view === view.data && entry.type === "rendered") &&
        !builtinTools.has(name) &&
        !command.allowRendered
      )
        throw new ToolFailure("read_only_view", "Rendered views only support observation tools");
    }
    let resolved: JsonObject;
    try {
      // The arm envelope preserves raw nested arguments; prepare the saved surface command
      // separately so secret contents and schema transforms are never applied twice.
      resolved = name === "arm" ? args : this.masking.resolve(args);
    } catch {
      throw new ToolFailure("unknown_secret", "Unknown secret reference");
    }
    if (!fitsJson(resolved))
      throw new ToolFailure("invalid_input", "Resolved tool arguments are too large");
    const parsed = command.inputSchema.safeParse(resolved);
    if (
      !parsed.success ||
      !fitsJson(parsed.data) ||
      (context.view && parsed.data.view !== context.view) ||
      (command.viewArgs ?? []).some((key) => parsed.data[key] !== args[key])
    )
      throw new ToolFailure("invalid_input", "Invalid tool arguments");
    for (const key of command.viewArgs ?? []) {
      const related = idSchema.safeParse(parsed.data[key]);
      if (!related.success) throw new ToolFailure("invalid_input", "A related view is required");
      this.viewDriver(related.data, session.actor);
    }
    context = {
      ...context,
      recordPlaywright: this.steps.get(session.actor)?.recordPlaywright,
      level: this.steps.get(session.actor)?.level,
      step: this.steps.has(session.actor)
        ? this.steps.get(session.actor)!.step
        : this.options.currentStep?.(session.actor),
    };
    if (builtinStepTools.has(name) && !context.step)
      throw new ToolFailure("no_active_step", "No active step for this actor");
    return { command, parsed, driver, context };
  }

  async replay(
    request: ReplayRequest,
    context: DriverContext,
    expect: StageDriversExpect
  ): Promise<ReplayResponse> {
    const current = this.steps.get(request.actor);
    if (current?.step !== request.step)
      return { ok: false, commandIndex: 0, reason: "Replay step is no longer active" };
    // Validate the entire sequence before resolving any credential or executing any effect.
    if (
      cacheContainsPrivateData(request, this.masking.redactor) ||
      hasReplaySecretReference(request.postconditions) ||
      request.commands.some(
        (command, index) =>
          !replaySecretsAllowed(command) ||
          "ref" in command.args ||
          "targetRef" in command.args ||
          Object.keys(command.args).some((key) => /selector|xpath|css/i.test(key)) ||
          (command.arm && (!current.barrier || index !== request.commands.length - 1)) ||
          (["web_click", "web_fill", "web_press", "web_select"].includes(command.tool) &&
            !command.target) ||
          (command.tool.startsWith("screen_") && !command.target)
      )
    )
      return { ok: false, commandIndex: 0, reason: "Replay cache failed safety validation" };
    const completed: ReplayRequest["commands"] = [];
    for (const [commandIndex, command] of request.commands.entries()) {
      context.signal.throwIfAborted();
      if (this.steps.get(request.actor) !== current)
        return { ok: false, commandIndex, reason: "Replay step is no longer active" };
      const args = { ...command.args };
      if (
        command.target?.layer === "semantic" &&
        ["web_click", "web_fill", "web_press", "web_select", "web_scroll", "web_wait_for"].includes(
          command.tool
        ) &&
        !(command.tool === "web_wait_for" && args.text)
      )
        // Shared agent schemas require a snapshot ref (or ref/text for waits).
        // This sentinel only satisfies validation; execution and arm capture
        // resolve session.replay's trusted semantic target before locating/acting.
        args.ref = "e0";
      let captured: import("@corvo/qa-engine/protocol").ActionTarget | undefined;
      const result = await this.call(
        {
          actor: request.actor,
          replay: command,
          signal: context.signal,
          emit: (event) => {
            if (event.kind === "action") captured = event.target;
            return context.emit({ ...event, actor: request.actor, by: "replay" });
          },
        },
        command.arm ? "arm" : command.tool,
        command.arm ? { tool: command.tool, args } : args
      );
      context.signal.throwIfAborted();
      if (!result.ok)
        return {
          ok: false,
          commandIndex,
          reason: result.error.message,
          completed,
          retrySafe: ["replay_target_changed", "replay_focus_changed"].includes(result.error.code),
        };
      // Fresh captures belong to this run, including any pixel fallback evidence.
      const { cropImage: _crop, endCropImage: _endCrop, target: _oldTarget, ...saved } = command;
      if (captured?.layer === "semantic") {
        const { ref: _ref, ...target } = captured;
        completed.push({ ...saved, target });
      } else completed.push({ ...saved, ...(captured && { target: captured }) });
    }
    // Together conditions are checked by the conductor after every arm is released.
    if (!request.commands.some((command) => command.arm)) {
      for (const condition of request.postconditions) {
        const result = await expect(
          {
            actor: request.actor,
            step: request.step,
            condition,
            ...(typeof condition.view === "string" && { view: condition.view }),
          },
          context
        );
        if (!result.passed)
          return {
            ok: false,
            commandIndex: request.commands.length,
            reason: "Replay postcondition failed",
            completed,
            retrySafe: true,
          };
      }
    }
    return { ok: true };
  }

  async fire(request: FireRequest, context: DriverContext): Promise<FireResponse> {
    context.signal.throwIfAborted();
    const pending = request.actors.map((actor) => ({ actor, command: this.armed.get(actor) }));
    const missing = pending
      .filter(({ command }) => !command || command.barrier !== request.barrier || command.consumed)
      .map(({ actor }) => actor);
    if (missing.length)
      throw new StageError(
        409,
        "not_armed",
        `Together ${request.barrier} missing armed actors: ${missing.join(", ")}`
      );
    const participants = [...this.steps]
      .filter(([, step]) => step.barrier === request.barrier)
      .map(([actor]) => actor);
    if (
      participants.length !== request.actors.length ||
      participants.some((actor) => !request.actors.includes(actor))
    )
      throw new StageError(409, "participants", "Fire must include every together participant");
    const commands = pending.map(({ actor, command }) => {
      const session: ActorSession = {
        actor,
        replay: command!.replay,
        signal: context.signal,
        emit: (event) =>
          context.emit({ ...event, actor, by: command!.replay ? "replay" : "conductor" }),
      };
      const saved = command!;
      const current = this.steps.get(actor);
      if (current?.step !== saved.step || current.barrier !== saved.barrier)
        throw new StageError(409, "stale_arm", "Armed step is no longer active");
      try {
        this.prepare(session, saved.tool, saved.args);
      } catch {
        throw new StageError(409, "invalid_arm", "Armed command is no longer available");
      }
      return { actor, saved, session };
    });
    // Consume synchronously before reserving queues: concurrent /fire requests cannot repeat effects.
    for (const { saved } of commands) saved.consumed = true;
    const views = commands.flatMap(({ saved, session }) => {
      const { command, context } = this.prepare(session, saved.tool, saved.args);
      return context.view
        ? [context.view, ...(command.viewArgs ?? []).map((key) => saved.args[key] as string)]
        : [];
    });
    if (views.some((view) => (this.queues.get(view)?.depth ?? 0) >= MAX_VIEW_QUEUE_DEPTH))
      throw new StageError(429, "queue_full", "View queue is full");
    return this.enqueue([...new Set(views)], async () => {
      let release!: () => void;
      let reject!: (error: unknown) => void;
      const ready = new Promise<void>((resolve, fail) => {
        release = resolve;
        reject = fail;
      });
      // A validation or observation may fail before any participant waits.
      void ready.catch(() => {});
      let remaining = commands.length;
      const actions = await Promise.all(
        commands.map(async ({ actor, saved, session }) => {
          let startedAt: number | undefined;
          const result = await this.dispatch(
            session,
            saved.tool,
            saved.args,
            this.options.clock.now(),
            undefined,
            {
              ready: () => {
                if (--remaining === 0) {
                  try {
                    context.signal.throwIfAborted();
                    for (const { actor, saved } of commands) {
                      const current = this.steps.get(actor);
                      if (
                        this.armed.get(actor) !== saved ||
                        current?.step !== saved.step ||
                        current.barrier !== saved.barrier
                      )
                        throw new ToolFailure("stale_arm", "Armed step is no longer active");
                    }
                    release();
                  } catch (error) {
                    reject(error);
                  }
                }
                return ready;
              },
              started: () => {
                startedAt = this.options.clock.now();
              },
              failed: reject,
            }
          );
          return {
            actor,
            step: saved.step,
            tool: saved.tool,
            ...(startedAt !== undefined && { startedAt }),
            ok: result.ok,
          };
        })
      );
      const times = actions.flatMap((action) =>
        action.startedAt === undefined ? [] : [action.startedAt]
      );
      const maxSkewMs = times.length ? Math.max(...times) - Math.min(...times) : 0;
      const response = { barrier: request.barrier, actions, maxSkewMs };
      context.emit({ kind: "together_fired", by: "conductor", ...response });
      if (maxSkewMs > 100)
        context.emit({
          kind: "together_warning",
          by: "conductor",
          barrier: request.barrier,
          maxSkewMs,
          message: "Together release exceeded 100ms",
        });
      return response;
    });
  }

  private allowed(actor: string, name: string): boolean {
    const level = this.steps.get(actor)?.level;
    if (
      level === "pixel" &&
      (name.startsWith("web_") || name === "view_snapshot" || name === "view_text")
    )
      return false;
    if (level === "semantic" && name.startsWith("screen_")) return false;
    return this.options.permissions === undefined
      ? builtinTools.has(name)
      : (this.options.permissions[actor]?.includes(name) ?? false);
  }
  private listViews(actor: string): JsonObject[] {
    return this.surfaces
      .flatMap((surface) => surface.views?.list() ?? [])
      .filter((view) => view.actor === actor)
      .map((view) => ({ ...view }));
  }
  private viewDriver(view: string, actor: string): ViewDriver {
    const matches = this.surfaces.filter((surface) =>
      surface.views
        ?.list()
        .some((candidate) => candidate.view === view && candidate.actor === actor)
    );
    if (matches.length !== 1)
      throw new ToolFailure("forbidden", "View is not available to this actor");
    return matches[0]!.views!;
  }
  private changed(before: ViewObservation, after: ViewObservation): boolean {
    if (
      before.fingerprint !== after.fingerprint ||
      before.thumbnail.length !== after.thumbnail.length
    )
      return true;
    let difference = 0;
    for (let i = 0; i < before.thumbnail.length; i++)
      difference += Math.abs(before.thumbnail[i]! - after.thumbnail[i]!);
    return difference > before.thumbnail.length * 255 * 0.01;
  }
  private async enqueue<T>(views: readonly string[], execute: () => Promise<T>): Promise<T> {
    const queues = views.map((view) => ({
      view,
      queue: this.queues.get(view) ?? { tail: Promise.resolve(), depth: 0 },
    }));
    // Reserve all affected queues together; nested reservations can deadlock.
    const current = Promise.all(queues.map(({ queue }) => queue.tail)).then(execute);
    const settled = current.then(
      () => {},
      () => {}
    );
    for (const { view, queue } of queues) {
      queue.tail = settled;
      queue.depth++;
      this.queues.set(view, queue);
    }
    try {
      return await current;
    } finally {
      for (const { view, queue } of queues) {
        queue.depth--;
        if (queue.depth === 0) this.queues.delete(view);
      }
    }
  }
}
