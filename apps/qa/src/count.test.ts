import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { FakeHooks, ScriptedRuntime } from "@corvo/qa-engine/testing";
import { runCommand } from "./run-command";
import { FixedLeasePool } from "./adapters/fixed-lease-pool";
import { FileRunStore } from "./adapters/file-run-store";

it("runs count 3 through a real stage with isolated browser storage and three pool allocations", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-count-"));
  const site = createServer((_request, response) => {
    response.setHeader("content-type", "text/html");
    response.end(`<body><script>
      document.body.textContent = localStorage.getItem('email') + '/' + document.cookie;
      addEventListener('storage', () => { document.body.textContent = localStorage.getItem('email') + '/' + document.cookie; });
    </script></body>`);
  });
  site.listen(0, "127.0.0.1");
  try {
    await once(site, "listening");
    const address = site.address();
    if (!address || typeof address === "string") throw new Error("Missing fixture address");
    const origin = `http://127.0.0.1:${address.port}`;
    await writeFile(
      join(root, "config.yaml"),
      `projectId: count-test\ntargets:\n  local:\n    url: ${origin}\n    allow: [127.0.0.1]\n`
    );
    await writeFile(
      join(root, ".env.local"),
      `QA_RESOURCE_POOLS=${JSON.stringify({ "app-user": Object.fromEntries([1, 2, 3].map((i) => [`user-${i}`, { email: `member${i}@example.test` }])) })}\n`,
      { mode: 0o600 }
    );
    await writeFile(
      join(root, "count.flow.yaml"),
      `key: count\nname: Independent members\ntier: T1\nstory: Each member sees only their own browser storage\nrecord: []\nactors:\n  member: {count: 3, lease: app-user, views: [web]}\nviews:\n  web: {surface: web, owner: member}\nsetup:\n  - hook: seed-browser\nexpect_always:\n  - web.no_console_errors: {}\nsteps:\n  - id: read\n    do: Read the identity\n    expect:\n      - web.visible: {text: "{{lease.appUser}}/identity={{lease.appUser}}"}\n`
    );
    const runtime = new ScriptedRuntime([[{ kind: "turn_end", reason: "done" }]]);
    const hooks = new FakeHooks(async (_call, context) => ({
      storageStates: Object.fromEntries(
        Object.entries(context.stageViews).map(([actor, views]) => {
          const allocation = Object.values(context.leases)
            .flatMap((lease) => lease.allocations ?? [])
            .find((item) => item.actor === actor);
          if (!allocation) throw new Error(`Missing allocation for ${actor}`);
          const email = allocation.value.email;
          return [
            views.web,
            {
              cookies: [
                {
                  name: "identity",
                  value: email,
                  domain: "127.0.0.1",
                  path: "/",
                  expires: -1,
                  httpOnly: false,
                  secure: false,
                  sameSite: "Lax",
                },
              ],
              origins: [{ origin, localStorage: [{ name: "email", value: email }] }],
            },
          ];
        })
      ),
    }));
    expect(
      await runCommand(
        root,
        { root, retries: 0 },
        {
          runtime,
          hooks,
          leases: new FixedLeasePool(root, join(root, "lease-locks")),
          output: () => {},
        }
      )
    ).toBe(0);
    expect(runtime.starts.map((start) => start.actor).sort()).toEqual([
      "member-1",
      "member-2",
      "member-3",
    ]);
    expect(runtime.sessions.every((session) => session.closed)).toBe(true);
    const store = new FileRunStore(root);
    const [run] = await store.listRuns();
    const events = await store.readEvents(run.run.id);
    expect(events.find((event) => event.kind === "reviewer_result")).toMatchObject({
      result: { status: "skipped" },
    });
    const lease = events.find((event) => event.kind === "lease_acquired");
    expect(lease).toMatchObject({
      resources: [
        { actor: "member-1", resource: "user-1" },
        { actor: "member-2", resource: "user-2" },
        { actor: "member-3", resource: "user-3" },
      ],
    });
    expect(
      events
        .filter((event) => event.kind === "view_opened")
        .map((event) => event.view)
        .sort()
    ).toEqual(["member-1.web", "member-2.web", "member-3.web"]);
    expect(events.filter((event) => event.kind === "expect_result")).toHaveLength(6);
  } finally {
    await new Promise<void>((resolve, reject) =>
      site.close((error) => (error ? reject(error) : resolve()))
    );
    await rm(root, { recursive: true, force: true });
  }
}, 20000);
