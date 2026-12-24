import { expect, it } from "vitest";
import { SecretRedactor } from "./secret-redactor";

it("masks raw, escaped, URL-encoded and base64 values without reading credentials", () => {
  const secret = 'fake/秘密+token"\\';
  const redactor = new SecretRedactor();
  redactor.add([secret]);
  for (const form of [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    encodeURIComponent(secret).replace(/%[A-F\d]{2}/g, (part) => part.toLowerCase()),
    btoa(String.fromCharCode(...new TextEncoder().encode(secret))),
  ]) {
    expect(redactor.contains(form)).toBe(true);
    expect(redactor.text(form)).toBe("[redacted]");
  }
});

it("holds raw and encoded secrets across every possible chunk boundary", () => {
  const secret = 'fake/stream+secret"';
  const redactor = new SecretRedactor();
  redactor.add([secret]);
  for (const form of [
    secret,
    JSON.stringify(secret).slice(1, -1),
    encodeURIComponent(secret),
    btoa(secret),
  ]) {
    for (let split = 1; split < form.length; split++) {
      const stream = redactor.stream();
      const first = stream.push(`hello ${form}`.slice(0, 6 + split));
      expect(first).toBe("hello ");
      expect(first + stream.push(form.slice(split)) + stream.finish()).toBe("hello [redacted]");
    }
  }
});

it("masks unfinished secret prefixes on close and never rescans replacement text", () => {
  const redactor = new SecretRedactor();
  redactor.add(["fake-stream-secret", "redact"]);
  const stream = redactor.stream();
  expect(stream.push("fake-stream-sec") + stream.finish()).toBe("[redacted]");
  expect(redactor.text("fake-stream-secret")).toBe("[redacted]");
});

it.each(["s", "sk", "sk-"])("keeps a short unfinished suffix %s on close", (suffix) => {
  const redactor = new SecretRedactor();
  redactor.add(["sk-ant-fake-only-token"]);
  const stream = redactor.stream();
  expect(stream.push(`all ${suffix}`) + stream.finish()).toBe(`all ${suffix}`);
  expect(stream.finish()).toBe("");
});

it("still masks complete short secrets and longer unfinished suffixes", () => {
  const redactor = new SecretRedactor();
  redactor.add(["abc", "abcdef", "sk-ant-fake-only-token"]);
  for (const text of ["abc", "sk-a"]) {
    const stream = redactor.stream();
    expect(stream.push(text) + stream.finish()).toBe("[redacted]");
  }
});

it("keeps a three-character unfinished prefix but masks prefixes of four or more characters", () => {
  const redactor = new SecretRedactor();
  redactor.add(["fake-only-stream-secret"]);
  for (const [prefix, expected] of [
    ["fak", "fak"],
    ["fake", "[redacted]"],
    ["fake-", "[redacted]"],
  ] as const) {
    const stream = redactor.stream();
    expect(stream.push("all f")).toBe("all ");
    expect(stream.push(prefix.slice(1))).toBe("");
    expect(stream.finish()).toBe(expected);
    expect(stream.finish()).toBe("");
  }
});

it("masks secrets in nested tool and DOM fields named like protocol discriminants", () => {
  const redactor = new SecretRedactor();
  const secret = "fake-only-nested-secret";
  redactor.add([secret]);
  const fields = Object.fromEntries(
    [
      "kind",
      "type",
      "by",
      "phase",
      "modelAccess",
      "status",
      "verdict",
      "format",
      "level",
      "layer",
    ].map((key) => [key, secret])
  );
  const masked = Object.fromEntries(Object.keys(fields).map((key) => [key, "[redacted]"]));
  expect(redactor.json({ data: { tool: fields, dom: [{ attributes: fields }] } })).toEqual({
    data: { tool: masked, dom: [{ attributes: masked }] },
  });
  expect(redactor.json(fields)).toEqual(masked);
});

it("does not split a complete match to hold an overlapping prefix", () => {
  const redactor = new SecretRedactor();
  redactor.add(["abc", "bcdef"]);
  const stream = redactor.stream();
  expect(stream.push("abc") + stream.finish()).toBe("[redacted]");
});

it("holds the next secret after skipping a prefix inside a complete match", () => {
  const redactor = new SecretRedactor();
  redactor.add(["abc", "bcgxyz", "gfoobar"]);
  const stream = redactor.stream();
  expect(stream.push("abcg")).toBe("[redacted]");
  expect(stream.push("foobar") + stream.finish()).toBe("[redacted]");
});

// Synthetic stand-ins for the cookie and localStorage values of several signed-in browsers.
const sessionValues = (count: number) =>
  Array.from({ length: count }, (_, index) => {
    let state = index + 1;
    let value = `fake-session-${index}-`;
    while (value.length < 48) {
      state = (state * 1103515245 + 12345) % 2147483648;
      value += state.toString(36);
    }
    return value;
  });

it("masks with the registry of several signed-in browsers without stalling", () => {
  const values = sessionValues(200);
  const redactor = new SecretRedactor();
  redactor.add(values);
  const padding = "x".repeat(100_000);
  const started = performance.now();
  const masked = redactor.text(`${padding} ${values[123]} ${padding}`);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(masked).toBe(`${padding} [redacted] ${padding}`);
  const secret = values[150]!;
  const stream = redactor.stream();
  expect(
    stream.push(`hello ${secret.slice(0, 20)}`) +
      stream.push(`${secret.slice(20)} bye`) +
      stream.finish()
  ).toBe("hello [redacted] bye");
});

it("keeps leftmost-then-longest matching when forms are split across patterns", () => {
  const inner = "fake-inner-token-0123";
  const outer = `${inner}-${"and-a-much-longer-tail-".repeat(30)}`;
  const early = "left-short-secret";
  const late = `secret-${"then-a-much-longer-tail-".repeat(30)}`;
  const redactor = new SecretRedactor();
  redactor.add([...sessionValues(200), inner, outer, early, late]);
  expect(redactor.text(`a ${outer} b ${inner} c`)).toBe("a [redacted] b [redacted] c");
  expect(redactor.text(`left-short-${late}`)).toBe(
    `[redacted]-${"then-a-much-longer-tail-".repeat(30)}`
  );
});

it("masks once across pushes and follows a mid-stream add when forms are split across patterns", () => {
  const inner = "fake-inner-token-0123";
  const outer = `${inner}-${"and-a-much-longer-tail-".repeat(30)}`;
  const redactor = new SecretRedactor();
  redactor.add([...sessionValues(200), inner, outer]);
  const stream = redactor.stream();
  expect(stream.push(`a ${inner}`)).toBe("a ");
  expect(stream.push(`${outer.slice(inner.length)} b`)).toBe("[redacted] b");
  expect(stream.finish()).toBe("");

  const late = "fake-late-added-secret";
  const open = redactor.stream();
  expect(open.push("c ")).toBe("c ");
  redactor.add([late]);
  expect(open.push(late.slice(0, 10))).toBe("");
  expect(open.push(`${late.slice(10)} d`)).toBe("[redacted] d");
  expect(open.finish()).toBe("");
});

it("masks values too long for a compiled pattern", () => {
  const repeated = "q".repeat(60_000);
  const long = `AAAAAAAA${"fake-long-value-".repeat(3000)}`;
  const redactor = new SecretRedactor();
  redactor.add([...sessionValues(50), repeated, long]);
  expect(redactor.text(`a ${long} b ${repeated} c`)).toBe("a [redacted] b [redacted] c");
  expect(redactor.text(`a ${btoa(repeated)} b`)).toBe("a [redacted] b");
  const stream = redactor.stream();
  expect(stream.push(`a ${long.slice(0, 20_000)}`)).toBe("a ");
  expect(stream.push(`${long.slice(20_000)} b`) + stream.finish()).toBe("[redacted] b");
});

it("preserves keys and protocol values while masking free text, including short secrets", () => {
  const redactor = new SecretRedactor();
  redactor.add([
    "text",
    "agent",
    "pass",
    "page",
    "log",
    "x",
    "semantic",
    "low",
    "wait",
    "scope",
    "completed",
  ]);
  expect(redactor.json({ kind: "agent_text", by: "agent", text: "text agent x" })).toEqual({
    kind: "agent_text",
    by: "agent",
    text: "[redacted] [redacted] [redacted]",
  });
  expect(
    redactor.json({ kind: "view_opened", type: "page", verdict: "passed", level: "log" })
  ).toEqual({
    kind: "view_opened",
    type: "page",
    verdict: "passed",
    level: "log",
  });
  expect(redactor.json({ text: "x", "agent-token": "text", label: "private-agent" })).toEqual({
    text: "[redacted]",
    "agent-token": "[redacted]",
    label: "private-[redacted]",
  });
  expect(redactor.json({ target: { layer: "semantic" }, result: { verdict: "passed" } })).toEqual({
    target: { layer: "semantic" },
    result: { verdict: "passed" },
  });
  expect(
    redactor.json({
      status: "completed",
      item: "wait",
      category: "scope",
      severity: "low",
      originalVerdict: "passed",
      failureType: "agent",
      reason: "low scope wait completed",
    })
  ).toEqual({
    status: "completed",
    item: "wait",
    category: "scope",
    severity: "low",
    originalVerdict: "passed",
    failureType: "agent",
    reason: "[redacted] [redacted] [redacted] [redacted]",
  });
});

it.each([
  ["view_opened", "isolation", "context"],
  ["view_opened", "isolation", "process"],
  ["view_closed", "reason", "browser_disconnected"],
  ["view_closed", "reason", "context_close_timeout"],
])("preserves only the exact %s.%s enum %s at the event boundary", (kind, key, value) => {
  const redactor = new SecretRedactor("***");
  redactor.add([value]);
  const event = { kind, [key]: value };
  expect(redactor.event(event)[key]).toBe(value);
  expect(redactor.event({ ...event, [key]: value + "-other" })[key]).toBe("***-other");
  expect(redactor.event({ ...event, kind: "action" })).toMatchObject({ [key]: "***" });
  expect(redactor.event({ ...event, data: [event] }).data[0]![key]).toBe("***");
  expect(redactor.json(event)[key]).toBe("***");
});
it.each(["sk-ant-api03-fixture", "sk-proj-fixture_123", "sk-" + "synthetic".repeat(6)])(
  "redacts unregistered provider credentials across chunks",
  (key) => {
    const redactor = new SecretRedactor();
    expect(redactor.json({ message: key })).toEqual({ message: "[redacted]" });
    for (let i = 1; i < key.length; i++) {
      const stream = redactor.stream();
      expect(stream.push(key.slice(0, i)) + stream.push(key.slice(i)) + stream.finish()).toBe(
        "[redacted]"
      );
    }
  }
);

it("emits public word endings immediately and preserves short hyphenated field names", () => {
  const redactor = new SecretRedactor();
  const stream = redactor.stream();
  expect(stream.push("public-address")).toBe("public-address");
  expect(stream.push(" task")).toBe(" task");
  redactor.add(["sk-test-123"]);
  expect(redactor.json({ "sk-test-123": "sk-test-123", "sk-proj-fixture_only": "value" })).toEqual({
    "sk-test-123": "[redacted]",
    "[redacted]": "value",
  });
});

it("preserves all entries when credential-shaped field names collide with literal placeholders", () => {
  const r = new SecretRedactor();
  expect(
    r.json({ "sk-proj-fixture_a": 1, "sk-proj-fixture_b": 2, "[redacted]": 3, "[redacted]-1": 4 })
  ).toEqual({ "[redacted]-2": 1, "[redacted]-3": 2, "[redacted]": 3, "[redacted]-1": 4 });
  expect(r.contains("sk-proj-fixture_a")).toBe(true);
  expect(r.contains(".sk-fading-circle sk-xxxxxxxxxxxxxxxx")).toBe(false);
});

it("preserves a trailing CSS class and masks a provider key after a raw JSON escape", () => {
  const redactor = new SecretRedactor();
  for (const [source, expected] of [
    ["spinner sk-fading-circle", "spinner sk-fading-circle"],
    [String.raw`line\nsk-proj-synthetic`, String.raw`line\n[redacted]`],
  ] as const) {
    expect(redactor.text(source)).toBe(expected);
    for (let split = 0; split <= source.length; split++) {
      const stream = redactor.stream();
      expect(
        stream.push(source.slice(0, split)) + stream.push(source.slice(split)) + stream.finish()
      ).toBe(expected);
    }
  }
});

it("masks the full registered gateway token including punctuation across every split", () => {
  const token = "sk-" + "fixture".repeat(6) + ".suffix+more/end=";
  const redactor = new SecretRedactor();
  redactor.add([token]);
  expect(redactor.text("token " + token + " done")).toBe("token [redacted] done");
  for (let i = 0; i <= token.length; i++) {
    const stream = redactor.stream();
    expect(
      stream.push("token " + token.slice(0, i)) +
        stream.push(token.slice(i) + " done") +
        stream.finish()
    ).toBe("token [redacted] done");
  }
});

it("masks the full provider key even when a shorter prefix was registered", () => {
  const r = new SecretRedactor();
  r.add(["sk-proj-"]);
  expect(r.text("sk-proj-synthetic")).toBe("[redacted]");
});
