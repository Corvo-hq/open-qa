import type { ScreenAccess } from "../screen-url";
import { serve } from "@hono/node-server";
import {
  loadClassificationRegistry,
  SecretRedactor,
  type ClassificationRegistry,
} from "@corvo/qa-engine";
import { QaDatabase } from "../db/database";
import { PgClassificationStore } from "../adapters/pg-classification-store";
import { PgReplayCache } from "../adapters/pg-replay-cache";
import { DbLeasePool } from "../adapters/db-lease-pool";
import type { EventObjects } from "../db/event-chunks";
import { createQaServer } from "./app";
import { validateProjectGrants, type AuthPolicy } from "./auth";
import { backend } from "./errors";
import { PgServerRepository } from "./repository";
import { PgCredentialService, type CredentialSecrets } from "./credentials";
import { startLeaseMaintenance, type LeaseAlert } from "./maintenance";
export { createQaServer } from "./app";
export { remoteVerifier, jwtVerifier, type AuthPolicy } from "./auth";
export { PgServerRepository, type ServerRepository } from "./repository";
export { PgCredentialService, type CredentialSecrets } from "./credentials";
export { startLeaseMaintenance } from "./maintenance";

export function startQaServer(options: {
  db: QaDatabase;
  auth: AuthPolicy;
  objects: EventObjects;
  secrets: CredentialSecrets;
  classificationRegistry?: ClassificationRegistry;
  projects: Readonly<Record<string, { secretProject: string }>>;
  alert: (event: LeaseAlert) => Promise<void>;
  screenAccess?: (project: string, runId: string) => Promise<ScreenAccess | undefined>;
  hostname?: string;
  port?: number;
}) {
  validateProjectGrants(options.auth, options.projects);
  const objects: EventObjects = {
    putImmutable: (key, data) =>
      backend("object-store", () => options.objects.putImmutable(key, data)),
    read: (key) => backend("object-store", () => options.objects.read(key)),
    remove: (key) => backend("object-store", () => options.objects.remove(key)),
  };
  const redactor = new SecretRedactor();
  const repositories = new Map(
    Object.entries(options.projects).map(([project]) => [
      project,
      new PgServerRepository(options.db, project, objects, redactor),
    ])
  );
  const caches = new Map(
    Object.keys(options.projects).map((project) => [
      project,
      new PgReplayCache(options.db, project, redactor),
    ])
  );
  const registry = options.classificationRegistry ?? loadClassificationRegistry();
  const classifications = new Map(
    Object.keys(options.projects).map((project) => [
      project,
      new PgClassificationStore(
        options.db,
        project,
        undefined,
        registry.findProject(project) ?? null
      ),
    ])
  );
  const credentials = new Map(
    Object.entries(options.projects).map(([project, config]) => [
      project,
      new PgCredentialService(options.db, project, config.secretProject, options.secrets),
    ])
  );
  const required = <T>(items: Map<string, T>, project: string): T => {
    const item = items.get(project);
    if (!item) throw new Error("Unknown QA project");
    return item;
  };
  const app = createQaServer({
    auth: options.auth,
    screenAccess: options.screenAccess,
    redactor,
    repository: (project) => required(repositories, project),
    credentials: (project) => required(credentials, project),
    classifications: (project) => required(classifications, project),
    replayCache: (project) => required(caches, project),
  });
  const maintenance = Object.keys(options.projects).map((project) =>
    startLeaseMaintenance(
      project,
      new DbLeasePool(options.db, project, "qa-server-maintenance", async () => {
        throw new Error("Resource resolution is unavailable in qa-server");
      }),
      options.alert
    )
  );
  const server = serve({
    fetch: app.fetch,
    hostname: options.hostname ?? "127.0.0.1",
    port: options.port ?? 4100,
  });
  return {
    app,
    server,
    async close() {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
      await Promise.all(maintenance.map((item) => item.stop()));
    },
  };
}
