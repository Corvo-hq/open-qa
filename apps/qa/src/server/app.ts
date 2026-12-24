import { readScreenFrames, type ScreenAccess } from "../screen-url";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import {
  replayCacheId,
  parseReplayCacheId,
  SecretRedactor,
  ClassificationRegistryError,
  type ClassificationStore,
  type ReplayCache,
} from "@corvo/qa-engine";
import {
  classificationPatchSchema,
  serverIdSchema,
  submitBatchSchema,
  credentialConnectSchema,
  publicationKinds,
  publicationSchemas,
  artifactPathSchema,
  eventsPageSchema,
} from "@corvo/qa-engine/protocol";
import { authenticate, type AuthPolicy, type Principal, type Permission } from "./auth";
import { Conflict, type ServerRepository } from "./repository";
import { projectUserId, type CredentialService } from "./credentials";
import { InvalidRequest, logFailure, ServerFailure } from "./errors";

type Env = {
  Variables: {
    principal: Principal;
    project: string;
    repository: ServerRepository;
    userId: string;
  };
};
export interface QaServerOptions {
  auth: AuthPolicy;
  repository: (project: string) => ServerRepository;
  credentials: (project: string) => CredentialService;
  replayCache?: (project: string) => ReplayCache;
  classifications?: (project: string) => ClassificationStore;
  redactor?: SecretRedactor;
  /** Worker-owned, project-scoped ephemeral screen capabilities; never run metadata. */
  screenAccess?: (project: string, runId: string) => Promise<ScreenAccess | undefined>;
  livePollMs?: number;
  liveMaxMs?: number;
  liveConnectionsPerPrincipal?: number;
}
const cursor = z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const limit = z.coerce.number().int().min(1).max(1000);
const keySchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export function createQaServer(options: QaServerOptions) {
  const app = new Hono<Env>();
  const redactor = options.redactor ?? new SecretRedactor();
  const liveLimit = options.liveConnectionsPerPrincipal ?? 2;
  if (!Number.isSafeInteger(liveLimit) || liveLimit < 1)
    throw new Error("Invalid live connection limit");
  const liveConnections = new Map<string, number>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    c.header("Vary", "Authorization, CF-Access-JWT-Assertion, X-QA-Project");
    c.header("X-Content-Type-Options", "nosniff");
    let principal: Principal;
    try {
      principal = await authenticate(c.req.raw, options.auth);
    } catch (error) {
      logFailure(
        error instanceof ServerFailure ? error.category : "identity-rejected",
        "authentication"
      );
      return c.json({ error: "Unauthorized" }, 401);
    }
    const scoped = c.req.path.startsWith("/projects/") ? c.req.path.split("/")[2] : undefined;
    const header = c.req.header("X-QA-Project");
    const project = serverIdSchema.safeParse(scoped ?? header);
    if (
      !project.success ||
      (scoped && header && header !== scoped) ||
      !Object.hasOwn(principal.grants, project.data)
    )
      return c.json({ error: "Forbidden" }, 403);
    if (!["GET", "HEAD"].includes(c.req.method) && c.req.header("X-QA-Request") !== "1")
      return c.json({ error: "Missing request intent" }, 403);
    c.set("principal", principal);
    c.set("project", project.data);
    c.set("userId", projectUserId(principal.id, project.data));
    c.set("repository", options.repository(project.data));
    await next();
  });
  app.use(
    "*",
    bodyLimit({
      maxSize: 1024 * 1024,
      onError: (c) => c.json({ error: "Request is too large" }, 413),
    })
  );
  app.onError((error, c) => {
    const invalid =
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      error instanceof InvalidRequest ||
      error instanceof ClassificationRegistryError;
    logFailure(
      error instanceof ServerFailure
        ? error.category
        : invalid
          ? "invalid-request"
          : error instanceof Conflict
            ? "conflict"
            : "repository",
      c.req.routePath,
      c.get("project")
    );
    if (invalid) return c.json({ error: "Invalid request" }, 400);
    if (error instanceof Conflict) return c.json({ error: "Conflicting request" }, 409);
    return c.json({ error: "QA service unavailable" }, 503);
  });
  const api = new Hono<Env>();
  const allowed = (c: Context<Env>, permission: Permission) =>
    c.get("principal").grants[c.get("project")]?.includes(permission);
  api.use("*", async (c, next) => {
    const path = c.req.path.replace(/^\/projects\/[^/]+(?=\/|$)/, "");
    const permission: Permission =
      (path.endsWith("/classification") && c.req.method === "PATCH") ||
      path === "/cache" ||
      path.startsWith("/cache/")
        ? "review"
        : path === "/credentials" || path.startsWith("/credentials/")
          ? "credentials"
          : path.startsWith("/publications/") && c.req.method === "PUT"
            ? "publish"
            : c.req.method === "GET" || c.req.method === "HEAD"
              ? "read"
              : path.endsWith("/cancel")
                ? "cancel"
                : "submit";
    if (
      !allowed(c, permission) ||
      (["credentials", "review"].includes(permission) && c.get("principal").kind !== "human")
    )
      return c.json({ error: "Forbidden" }, 403);
    await next();
  });
  const json = (c: Context<Env>, data: unknown) => c.json(redactor.json(data));
  const missing = (c: Context<Env>) => c.json({ error: "Not found" }, 404);
  api.get("/cache/pending", async (c) => {
    const cache = options.replayCache?.(c.get("project"));
    if (!cache?.pending) throw new ServerFailure("repository");
    return json(
      c,
      (await cache.pending()).map((entry) => ({ id: replayCacheId(entry), ...entry }))
    );
  });
  for (const action of ["approve", "reject"] as const)
    api.post(`/cache/:id/${action}`, async (c) => {
      const id = c.req.param("id");
      try {
        parseReplayCacheId(id);
      } catch {
        throw new InvalidRequest();
      }
      const cache = options.replayCache?.(c.get("project"));
      if (!cache || (action === "approve" ? !cache.approve : !cache.reject))
        throw new ServerFailure("repository");
      try {
        const entry =
          action === "approve" && cache.approve
            ? await cache.approve(id, {
                approvedBy: c.get("principal").id,
                requireIndependentReview: true,
              })
            : await cache.reject?.(id, c.get("principal").id);
        if (!entry) throw new Conflict();
        return json(c, {
          id: replayCacheId(entry),
          approval: entry.approval,
          approvedBy: entry.approvedBy,
          approvedAt: entry.approvedAt,
          rejectedBy: entry.rejectedBy,
          rejectedAt: entry.rejectedAt,
        });
      } catch {
        // Adapter diagnostics can contain private cache data. A repeated/stale review is a conflict.
        throw new Conflict();
      }
    });
  api.get("/usage", async (c) => {
    const flow = serverIdSchema.parse(c.req.query("flow"));
    const repository = c.get("repository");
    if (!repository.recentUsage) return c.json({ error: "Usage history unavailable" }, 503);
    return json(c, { samples: await repository.recentUsage(flow) });
  });
  api.post("/batches", async (c) => {
    const input = submitBatchSchema.parse(await c.req.json());
    const key = keySchema.parse(c.req.header("Idempotency-Key"));
    const kind = c.get("principal").kind;
    if (kind !== "human" && input.modelAccess !== "team")
      return c.json({ error: "Automation requires team credentials" }, 400);
    const batch = await c
      .get("repository")
      .submit(
        c.get("userId"),
        kind === "human" ? "developer" : kind === "github" ? "pr-label" : "schedule",
        key,
        input
      );
    return json(c, batch);
  });
  api.get("/batches", async (c) =>
    json(c, {
      schemaVersion: 1,
      projectId: c.get("project"),
      batches: await c
        .get("repository")
        .batches(limit.parse(c.req.query("limit") ?? 20), cursor.parse(c.req.query("offset") ?? 0)),
    })
  );
  api.get("/batches/:id", async (c) => {
    const batch = await c.get("repository").batch(serverIdSchema.parse(c.req.param("id")));
    return batch ? json(c, batch) : missing(c);
  });
  api.get("/runs/:id", async (c) => {
    const run = await c.get("repository").run(serverIdSchema.parse(c.req.param("id")));
    return run ? json(c, run) : missing(c);
  });
  api.get("/runs/:id/screen", async (c) => {
    const id = serverIdSchema.parse(c.req.param("id"));
    const run = await c.get("repository").run(id);
    if (!run) return missing(c);
    const access = !run.result && (await options.screenAccess?.(c.get("project"), id));
    return c.json({ available: !!access });
  });
  api.get("/runs/:id/screen/frames", async (c) => {
    const id = serverIdSchema.parse(c.req.param("id"));
    const run = await c.get("repository").run(id);
    if (!run) return missing(c);
    const access = !run.result && (await options.screenAccess?.(c.get("project"), id));
    if (!access) return c.json({ error: "Screen unavailable" }, 404);
    try {
      return c.json(
        await readScreenFrames(
          access,
          AbortSignal.any([c.req.raw.signal, AbortSignal.timeout(10_000)])
        )
      );
    } catch {
      return c.json({ error: "Screen unavailable or access expired" }, 503);
    }
  });
  api.get("/runs/:id/classification", async (c) => {
    const store = options.classifications?.(c.get("project"));
    if (!store) throw new ServerFailure("repository");
    const record = await store.getClassification(serverIdSchema.parse(c.req.param("id")));
    return record ? json(c, record) : missing(c);
  });
  api.patch("/runs/:id/classification", async (c) => {
    const id = serverIdSchema.parse(c.req.param("id"));
    const input = classificationPatchSchema.parse(await c.req.json());
    const store = options.classifications?.(c.get("project"));
    if (!store) throw new ServerFailure("repository");
    if (!(await store.getClassification(id))) return missing(c);
    return json(
      c,
      await store.labelClassification(id, { ...input, modifiedBy: c.get("principal").id })
    );
  });
  api.get("/runs/:id/events", async (c) => {
    const id = serverIdSchema.parse(c.req.param("id"));
    const after = cursor.parse(c.req.query("after") ?? 0);
    const pageLimit = limit.parse(c.req.query("limit") ?? 100);
    if (!(await c.get("repository").run(id))) return missing(c);
    const events = await c.get("repository").events(id, after, pageLimit);
    const { events: batch, ...page } = eventsPageSchema.parse({
      schemaVersion: 1,
      projectId: c.get("project"),
      runId: id,
      events,
      next: events.at(-1)?.seq ?? after,
    });
    return c.json({ ...redactor.json(page), events: batch.map((event) => redactor.event(event)) });
  });
  api.get("/runs/:id/live", async (c) => {
    const id = serverIdSchema.parse(c.req.param("id"));
    let after = cursor.parse(c.req.query("after") ?? c.req.header("Last-Event-ID") ?? 0);
    const repository = c.get("repository");
    if (!(await repository.run(id))) return missing(c);
    const principalId = c.get("principal").id;
    const count = liveConnections.get(principalId) ?? 0;
    if (count >= liveLimit) {
      c.header("Retry-After", "1");
      return c.json({ error: "Live connection limit reached" }, 429);
    }
    liveConnections.set(principalId, count + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (liveConnections.get(principalId) ?? 1) - 1;
      if (remaining) liveConnections.set(principalId, remaining);
      else liveConnections.delete(principalId);
    };
    return streamSSE(c, async (stream) => {
      stream.onAbort(release);
      const deadline = Math.min(
        c.get("principal").expiresAt,
        Date.now() + (options.liveMaxMs ?? 30000)
      );
      try {
        while (!stream.aborted && !c.req.raw.signal.aborted && Date.now() < deadline) {
          const events = await repository.events(id, after, 1000);
          for (const event of events) {
            await stream.writeSSE({
              id: String(event.seq),
              event: "run-event",
              data: JSON.stringify(redactor.event(event)),
            });
            after = event.seq;
          }
          if (events.length === 1000) continue;
          const run = await repository.run(id);
          if (!run || (run.result && after >= run.lastSeq)) break;
          await stream.writeSSE({ event: "cursor", data: JSON.stringify({ after }) });
          await stream.sleep(options.livePollMs ?? 1000);
        }
      } catch (error) {
        logFailure(
          error instanceof ServerFailure ? error.category : "repository",
          "/runs/:id/live",
          c.get("project")
        );
        if (!stream.aborted)
          await stream.writeSSE({ event: "error", data: '{"error":"QA service unavailable"}' });
      } finally {
        release();
      }
    });
  });
  api.post("/runs/:id/cancel", async (c) => {
    const success = await c
      .get("repository")
      .cancel(serverIdSchema.parse(c.req.param("id")), c.get("userId"));
    return success ? json(c, { state: "cancel-requested" }) : missing(c);
  });
  api.post("/runs/:id/rerun", async (c) => {
    if (c.get("principal").kind !== "human") return c.json({ error: "Forbidden" }, 403);
    const batch = await c
      .get("repository")
      .rerun(
        serverIdSchema.parse(c.req.param("id")),
        c.get("userId"),
        keySchema.parse(c.req.header("Idempotency-Key"))
      );
    return batch ? json(c, batch) : missing(c);
  });
  api.get("/credentials", async (c) =>
    json(c, {
      schemaVersion: 1,
      projectId: c.get("project"),
      credentials: await options.credentials(c.get("project")).list(c.get("userId")),
    })
  );
  api.post("/credentials", async (c) => {
    const input = credentialConnectSchema.parse(await c.req.json());
    await options.credentials(c.get("project")).connect(c.get("userId"), input);
    return json(c, { state: "connected" });
  });
  api.delete("/credentials/:id", async (c) => {
    await options
      .credentials(c.get("project"))
      .revoke(c.get("userId"), z.enum(["claude-code", "pi"]).parse(c.req.param("id")));
    return json(c, { state: "revoked" });
  });
  api.get("/leases", async (c) =>
    json(c, {
      schemaVersion: 1,
      projectId: c.get("project"),
      leases: await c.get("repository").leases(),
    })
  );
  for (const kind of publicationKinds) {
    api.put(`/publications/${kind}`, async (c) => {
      const input = publicationSchemas[kind].parse(await c.req.json());
      if (input.projectId !== c.get("project")) return c.json({ error: "Forbidden" }, 403);
      await c.get("repository").publish(kind, input);
      return json(c, { state: "recorded" });
    });
    api.get(`/${kind}`, async (c) => json(c, await c.get("repository").published(kind)));
  }
  api.get("/targets", async (c) => json(c, await c.get("repository").published("configuration")));
  api.get("/runs/:id/snapshot", async (c) => {
    const snapshot = await c.get("repository").snapshot(serverIdSchema.parse(c.req.param("id")));
    return snapshot ? json(c, snapshot) : missing(c);
  });
  api.get("/runs/:id/artifacts/*", async (c) => {
    const path = artifactPathSchema.parse(c.req.path.split("/artifacts/")[1]);
    const artifact = await c
      .get("repository")
      .artifact(serverIdSchema.parse(c.req.param("id")), path);
    if (!artifact) return missing(c);
    return new Response(artifact.data as Uint8Array<ArrayBuffer>, {
      headers: {
        ...(artifact.shotMasked !== undefined && {
          "X-Open-QA-Shot-Masked": String(artifact.shotMasked),
        }),
        "Content-Type": "application/octet-stream",
        "Content-Disposition":
          artifact.shotMasked === undefined
            ? "attachment"
            : `attachment; filename="${path.split("/").at(-1)!.slice(0, -4)}-mask-${artifact.shotMasked ? "verified" : "unverified"}.png"`,
        "Content-Security-Policy": "sandbox; default-src 'none'",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });
  app.route("/projects/:projectId", api);
  app.route("/", api);
  return app;
}
