import { expect, it } from "vitest";
import { compile, CompileError } from "./compile";
import { parseFlow, type FlowInput } from "./flow";
import { expandActorCount } from "./actor-count";

const base = {
  key: "count",
  name: "Count",
  story: "Members read a page",
  actors: { member: { count: 3, lease: "app-user", views: ["web"] } },
  views: { web: { surface: "web", owner: "member" } },
  steps: [
    { id: "open", do: "Read" },
    { id: "refresh", do: "Refresh", after: "open" },
  ],
} satisfies FlowInput;
it("expands actors and their ordered steps without mutating input", () => {
  const flow = parseFlow(base);
  const plan = compile(flow);
  expect(plan.lanes.map((l) => l.actor)).toEqual(["member-1", "member-2", "member-3"]);
  for (const [i, lane] of plan.lanes.entries()) {
    expect(lane.spec.lease).toBe("app-user");
    expect(lane.views).toEqual(["web"]);
    expect(lane.steps.map((s) => s.id)).toEqual([
      `open-member-${i + 1}`,
      `refresh-member-${i + 1}`,
    ]);
    expect(lane.steps[1].after).toEqual([`open-member-${i + 1}`]);
    expect(lane.steps.map((s) => s.sourceIndex)).toEqual([0, 1]);
  }
  expect(flow.actors.member.count).toBe(3);
});
it("fans cross-group dependencies out to all instances", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: { ...base.actors, observer: {} },
      steps: [
        { id: "open", actor: "member", do: "Read" },
        { id: "observe", actor: "observer", after: "open", do: "Observe" },
      ],
    })
  );
  expect(plan.lanes.at(-1)?.steps[0].after).toEqual([
    "open-member-1",
    "open-member-2",
    "open-member-3",
  ]);
});
it("rejects generated actor and step name collisions", () => {
  expect(() => compile(parseFlow({ ...base, actors: { ...base.actors, "member-1": {} } }))).toThrow(
    /collision/
  );
  expect(() =>
    compile(parseFlow({ ...base, steps: [...base.steps, { id: "open-member-1", do: "Read" }] }))
  ).toThrow(/collision/);
});
it("keeps count 1 actor and step names stable and hashes persona changes", () => {
  const build = (persona: string) =>
    compile(parseFlow({ ...base, actors: { member: { count: 1, persona } } }));
  expect(build("default").lanes[0].actor).toBe("member");
  expect(build("default").lanes[0].steps[0].id).toBe("open");
  expect(build("default").lanes[0].steps[0].stepHash).not.toBe(
    build("impatient").lanes[0].steps[0].stepHash
  );
});
it("rewrites same-group signals and rejects ambiguous cross-group signals", () => {
  const plan = compile(parseFlow({ ...base, steps: [{ do: "Read", wait_for: "member.ready" }] }));
  expect(plan.lanes.map((lane) => lane.steps[0].waitFor)).toEqual([
    "member-1.ready",
    "member-2.ready",
    "member-3.ready",
  ]);
  expect(() =>
    compile(
      parseFlow({
        ...base,
        actors: { ...base.actors, observer: {} },
        steps: [{ actor: "observer", do: "Read", wait_for: "member.ready" }],
      })
    )
  ).toThrow(/ambiguous/);
});
it("requires typed leases for independent counted allocations", () => {
  expect(() =>
    compile(parseFlow({ ...base, actors: { member: { count: 3, lease: "qa-1" } } }))
  ).toThrow(/typed lease kinds/);
});
it("preserves invalid multi-actor selectors for compiler diagnostics", () => {
  expect(() =>
    compile(
      parseFlow({
        ...base,
        actors: { ...base.actors, observer: {} },
        steps: [{ actor: ["member", "observer"], do: { member: "Read" } }],
      })
    )
  ).toThrow(/exactly one actor/);
});
it("resolves signal senders by their full name when actor names contain dots", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: { member: { count: 2 }, "member.child": { count: 2 } },
      views: {},
      steps: [{ actor: "member.child", do: "Read", wait_for: "member.child.ready" }],
    })
  );
  expect(plan.lanes.find((lane) => lane.actor === "member.child-1")?.steps[0].waitFor).toBe(
    "member.child-1.ready"
  );
});

it("limits count to 20 in both the schema and expansion", () => {
  expect(compile(parseFlow({ ...base, actors: { member: { count: 20 } } })).lanes).toHaveLength(20);
  for (const count of [21, 5000]) {
    expect(() => parseFlow({ ...base, actors: { member: { count } } })).toThrow(/20/);
    const flow = parseFlow(base);
    flow.actors.member.count = count;
    const issues: string[] = [];
    const result = expandActorCount(flow, (_path, message) => issues.push(message));
    expect(issues).toEqual([expect.stringMatching(/20/)]);
    expect(Object.keys(result.flow.actors)).toEqual(["member"]);
  }
});

it("rebinds counted variables throughout cloned steps without changing the input", () => {
  const flow = parseFlow({
    ...base,
    steps: [
      {
        id: "read",
        do: { member: "Read {{ vars.member.token }} and {{vars.shared}}" },
        judge: "Verify {{vars.member.token}}",
        save: { copy: "Read {{vars.member.token}}" },
        expect: [
          {
            "http.json": {
              url: "https://example.test/{{vars.member.token}}",
              equals: { nested: ["{{vars.member.token}}"] },
            },
          },
        ],
        wait_for: { "web.visible": { text: "{{vars.member.token}}" } },
      },
    ],
  });
  const original = structuredClone(flow);
  const plan = compile(flow);
  for (const lane of plan.lanes) {
    const step = lane.steps[0];
    expect(step.do).toBe(`Read {{ vars.${lane.actor}.token }} and {{vars.shared}}`);
    expect(step.judge).toBe(`Verify {{vars.${lane.actor}.token}}`);
    expect(step.save.copy).toBe(`Read {{vars.${lane.actor}.token}}`);
    expect(step.expect[0]).toMatchObject({
      url: `https://example.test/{{vars.${lane.actor}.token}}`,
      equals: { nested: [`{{vars.${lane.actor}.token}}`] },
    });
    expect(step.waitFor).toMatchObject({ text: `{{vars.${lane.actor}.token}}` });
  }
  expect(flow).toEqual(original);
});

it("rebinds counted variables in run before compile rejects it", () => {
  const flow = parseFlow({
    ...base,
    steps: [{ id: "read", run: "echo {{vars.member.token}}" }],
  });
  expect(expandActorCount(flow, () => {}).flow.steps.map((step) => step.run)).toEqual([
    "echo {{vars.member-1.token}}",
    "echo {{vars.member-2.token}}",
    "echo {{vars.member-3.token}}",
  ]);
  expect(() => compile(flow)).toThrow("the conductor does not support run yet");
});

it.each(["do", "expect", "wait_for", "save", "judge", "run"])(
  "rejects ambiguous cross-group variables in %s",
  (field) => {
    const reference = "{{vars.member.token}}";
    const step = {
      actor: "observer",
      do: "Read",
      [field]:
        field === "expect"
          ? [{ "web.visible": { text: reference } }]
          : field === "wait_for"
            ? { "web.visible": { text: reference } }
            : field === "save"
              ? { copy: reference }
              : reference,
    };
    expect(() =>
      compile(parseFlow({ ...base, actors: { ...base.actors, observer: {} }, steps: [step] }))
    ).toThrow(/variable from counted actor member is ambiguous/);
  }
);

it("keeps explicit instance and uncounted references and matches dotted actor names in full", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: { member: { count: 2 }, "member.child": { count: 2 }, observer: {} },
      views: {},
      steps: [
        {
          actor: "member.child",
          do: "Read {{vars.member.child.token}}, {{vars.member-1.token}} and {{vars.observer.token}}",
        },
      ],
    })
  );
  expect(plan.lanes.find((lane) => lane.actor === "member.child-1")?.steps[0].do).toBe(
    "Read {{vars.member.child-1.token}}, {{vars.member-1.token}} and {{vars.observer.token}}"
  );
});

it("rebinds invariant variables per applicable lane and preserves the source", () => {
  const flow = parseFlow({
    ...base,
    expect_always: [
      { "web.visible": { text: "{{ vars.member.token }} / {{vars.member-1.token}}" } },
      {
        "http.json": { url: "https://example.test", equals: { nested: ["{{vars.member.token}}"] } },
      },
    ],
  });
  const before = structuredClone(flow);
  const plan = compile(flow);
  for (const lane of plan.lanes) {
    expect(lane.expectAlways).toEqual([
      {
        type: "web.visible",
        view: "web",
        text: `{{ vars.${lane.actor}.token }} / {{vars.member-1.token}}`,
      },
      {
        type: "http.json",
        url: "https://example.test",
        equals: { nested: [`{{vars.${lane.actor}.token}}`] },
      },
    ]);
  }
  expect(flow).toEqual(before);
});

it.each([false, true])(
  "rejects counted invariant vars in another applicable lane (system: %s)",
  (system) => {
    expect(() =>
      compile(
        parseFlow({
          ...base,
          actors: { ...base.actors, observer: { kind: system ? "system" : "user" } },
          steps: [{ actor: "member", do: "Read" }],
          expect_always: [
            { "http.json": { url: "https://example.test", equals: "{{vars.member.token}}" } },
          ],
        })
      )
    ).toThrow("variable from counted actor member is ambiguous; use an explicit instance name");
  }
);

it("skips unrelated lanes before rebinding explicitly scoped invariant vars", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: { ...base.actors, observer: { views: ["other"] } },
      views: { ...base.views, other: { surface: "email" } },
      steps: [{ actor: "member", do: "Read" }],
      expect_always: [{ "web.visible": { view: "web", text: "{{vars.member.token}}" } }],
    })
  );
  expect(plan.lanes.at(-1)?.expectAlways).toEqual([]);
});

it("rejects counted invariant vars when no lane can own the condition", () => {
  expect(() =>
    compile(
      parseFlow({
        ...base,
        views: {},
        actors: { member: { count: 2 } },
        expect_always: [{ "web.visible": { text: "{{vars.member.token}}" } }],
      })
    )
  ).toThrow("variable from counted actor member is ambiguous; use an explicit instance name");
});

it("preserves count-one, explicit-instance and dotted-group invariant references", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: {
        member: { count: 2, views: [] },
        "member.child": { count: 2, views: ["web"] },
        observer: { count: 1, views: [] },
      },
      steps: [{ actor: "member.child", do: "Read" }],
      expect_always: [
        {
          "web.visible": {
            text: "{{vars.member.child.token}} {{vars.member-1.token}} {{vars.observer.token}}",
          },
        },
      ],
    })
  );
  expect(plan.lanes.find((lane) => lane.actor === "member.child-1")?.expectAlways?.[0].text).toBe(
    "{{vars.member.child-1.token}} {{vars.member-1.token}} {{vars.observer.token}}"
  );
});

it.each(["Send", { member: "Send", observer: "Observe" }])(
  "reports counted together participants before actor expansion (%j)",
  (instruction) => {
    const flow = parseFlow({
      ...base,
      actors: { ...base.actors, observer: { views: ["web"] } },
      steps: [{ together: ["member", "observer"], do: instruction }],
    });
    let error: unknown;
    try {
      compile(flow);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(CompileError);
    expect((error as CompileError).issues).toEqual([
      {
        path: ["steps", 0, "together", 0],
        message: "together does not support counted actors yet: member",
      },
    ]);
  }
);

it("allows count-one together participants alongside an unrelated counted group", () => {
  const plan = compile(
    parseFlow({
      ...base,
      actors: { ...base.actors, alice: { count: 1 }, bob: {} },
      steps: [{ id: "send", together: ["alice", "bob"], do: "Send" }],
    })
  );
  expect(plan.barriers).toEqual([
    { id: "send", actors: ["alice", "bob"], after: ["send/alice", "send/bob"] },
  ]);
});

it.each(["Send", { "member-1": "Send", observer: "Observe" }])(
  "reports generated together participants during schema validation (%j)",
  (instruction) => {
    const flow = {
      ...parseFlow(base),
      actors: { member: { count: 3, lease: "app-user" }, observer: {} },
      steps: [{ together: ["member-1", "observer"], do: instruction }],
    };
    expect(() => compile(flow)).toThrow("together does not support counted actors yet: member");
    expect(() => parseFlow(flow)).toThrow("together does not support counted actors yet: member");
  }
);

it.each(["member-0", "member-4", "other-1"])(
  "retains unknown-actor errors for names outside counted instances (%s)",
  (actor) => {
    expect(() => parseFlow({ ...base, steps: [{ together: [actor], do: "Send" }] })).toThrow(
      `unknown actor ${actor}`
    );
  }
);
