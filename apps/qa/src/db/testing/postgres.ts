import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";

const exec = promisify(execFile);

async function dockerHosts(): Promise<string[]> {
  if (process.env.TESTCONTAINERS_HOST_OVERRIDE) return [process.env.TESTCONTAINERS_HOST_OVERRIDE];
  const { stdout: context } = await exec("docker", [
    "context",
    "inspect",
    "--format",
    "{{.Endpoints.docker.Host}}",
  ]);
  const endpoint = new URL(process.env.DOCKER_HOST ?? context.trim());
  const { stdout: gateway } = await exec("docker", [
    "network",
    "inspect",
    "bridge",
    "--format",
    "{{range .IPAM.Config}}{{.Gateway}}{{end}}",
  ]);
  return [
    ...new Set(
      [
        ...(endpoint.hostname ? [endpoint.hostname.replace(/^\[|\]$/g, "")] : []),
        "127.0.0.1",
        "host.docker.internal",
        gateway.trim(),
      ].filter(Boolean)
    ),
  ];
}

export async function postgresFixture() {
  try {
    await exec("docker", ["info", "--format", "{{.ServerVersion}}"], { timeout: 10_000 });
  } catch {
    return undefined;
  }
  const name = `open-qa-test-${randomUUID()}`;
  const password = randomUUID();
  const cleanup = () => exec("docker", ["rm", "-f", "-v", name], { timeout: 30_000 });
  try {
    await exec(
      "docker",
      [
        "run",
        "-d",
        "--name",
        name,
        "-e",
        `POSTGRES_PASSWORD=${password}`,
        "-e",
        "POSTGRES_DB=qa",
        "-p",
        // The runner may use the host's Docker socket from another network namespace.
        // Publish an ephemeral port with a unique, disposable fixture credential.
        "5432",
        "postgres:17-alpine",
      ],
      { timeout: 120_000 }
    );
    const { stdout } = await exec("docker", ["port", name, "5432/tcp"]);
    const port = Number(stdout.trim().split("\n")[0]!.split(":").at(-1));
    const hosts = await dockerHosts();
    const { stdout: address } = await exec("docker", [
      "inspect",
      "--format",
      "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
      name,
    ]);
    // Sibling containers can reach this address even when the host firewall
    // blocks connections from the Docker bridge to published host ports.
    const targets = [
      ...hosts.map((host) => ({ host, port })),
      ...(address.trim() && !process.env.TESTCONTAINERS_HOST_OVERRIDE
        ? [{ host: address.trim(), port: 5432 }]
        : []),
    ];
    const connections = targets.map(({ host, port }) => {
      const url = new URL("postgresql://postgres@localhost/qa");
      url.password = password;
      url.searchParams.set("sslmode", "disable");
      url.hostname = host.includes(":") ? `[${host}]` : host;
      url.port = String(port);
      const pool = new Pool({
        connectionString: url.href,
        connectionTimeoutMillis: 1000,
        query_timeout: 1000,
        max: 1,
      });
      pool.on("error", () => {});
      return { url: url.href, pool };
    });
    const deadline = Date.now() + 30_000;
    try {
      for (;;) {
        const results = await Promise.allSettled(
          connections.map(({ pool }) => pool.query("SELECT 1"))
        );
        const ready = results.findIndex((result) => result.status === "fulfilled");
        if (ready !== -1) return { url: connections[ready]!.url, cleanup };
        if (Date.now() >= deadline) {
          const { stdout: state } = await exec("docker", [
            "inspect",
            "--format",
            "{{.State.Status}} (exit {{.State.ExitCode}})",
            name,
          ]);
          throw new Error(
            `PostgreSQL fixture unreachable via ${targets.map(({ host, port }) => `${host}:${port}`).join(", ")}; container ${state.trim()}`
          );
        }
        await delay(100);
      }
    } finally {
      await Promise.all(connections.map(({ pool }) => pool.end()));
    }
  } catch (error) {
    await cleanup();
    throw error;
  }
}
