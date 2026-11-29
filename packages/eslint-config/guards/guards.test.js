import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Linter, RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import guards, { GUARDED_RULES, plugin } from "./index.js";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester();
const tsTester = new RuleTester({ languageOptions: { parser: tseslint.parser } });

tsTester.run("no-internal-vi-mock", plugin.rules["no-internal-vi-mock"], {
  valid: [
    'vi.mock("@corvo/db");',
    'vi.mock("node:fs", () => ({}));',
    'vi.doMock("e2b");',
    "vi.mock(somePath);",
    'jest.mock("./x");',
    'vi.spyOn(clock, "now");',
  ],
  invalid: [
    { code: 'vi.mock("./store");', errors: [{ messageId: "internal" }] },
    { code: 'vi.mock("../lib/logger", () => ({}));', errors: [{ messageId: "internal" }] },
    { code: 'vi.doMock("@/modules/slack/chat");', errors: [{ messageId: "internal" }] },
    { code: "vi.mock(`./store`);", errors: [{ messageId: "internal" }] },
    {
      code: 'vi.mock(import("./store"), async (orig) => ({ ...(await orig<typeof import("./store")>()) }));',
      errors: [{ messageId: "internal" }],
    },
    { code: 'vitest.mock(".");', errors: [{ messageId: "internal" }] },
  ],
});

tester.run("no-ticket-refs", plugin.rules["no-ticket-refs"], {
  valid: [
    "// Retry once: the provider drops the first connection after a deploy.",
    "// Works around vercel/next.js#1234 until it ships.",
    "// See https://example.com/page#2 and the &#123; entity.",
    "/* The page title is the H1; H2 marks a section. */",
    "// UTF-8 and SHA-256 and K8s are not codes.",
    'const s = "issue #811 and K142";',
    "// gh auth setup-git #1, then attempt #2",
    "// H264 video, the F1 key, Q4 planning, H7 and K8s are not codes.",
    "// Keeps SL3 and HE2 true.",
  ],
  invalid: [
    { code: "// fixes issue #811", errors: [{ messageId: "code", data: { code: "#811" } }] },
    { code: "// see #12", errors: [{ messageId: "code", data: { code: "#12" } }] },
    { code: "// until H81", errors: [{ messageId: "code", data: { code: "H81" } }] },
    { code: "/** Added for K227. */", errors: [{ messageId: "code", data: { code: "K227" } }] },
    { code: "// see H12", errors: [{ messageId: "code", data: { code: "H12" } }] },
    { code: "// until H-2 ships", errors: [{ messageId: "code", data: { code: "H-2" } }] },
    { code: "// UX-16: tell the admins", errors: [{ messageId: "code", data: { code: "UX-16" } }] },
    { code: "// as Q12.1 decided", errors: [{ messageId: "code", data: { code: "Q12.1" } }] },
    { code: "// F-10/F-24", errors: [{ messageId: "code" }, { messageId: "code" }] },
    {
      code: "const a = 1;\n// (#583, KL-4)",
      errors: [
        { messageId: "code", line: 2, column: 5 },
        { messageId: "code", line: 2, column: 11 },
      ],
    },
  ],
});

tester.run("no-guard-disable", plugin.rules["no-guard-disable"], {
  valid: [
    "// eslint-disable-next-line no-console\nconsole.log(1);",
    "/* eslint-disable no-console -- a script */",
    "// eslint-enable",
    "/* eslint no-console: off */",
    "// The eslint-disable comments in this file are for no-console.",
  ],
  invalid: [
    {
      code: "/* eslint-disable max-lines */",
      options: [{ rules: ["max-lines"] }],
      errors: [{ messageId: "named", data: { rule: "max-lines" } }],
    },
    {
      code: "debugger; // eslint-disable-line no-debugger",
      options: [{ rules: ["no-debugger"] }],
      errors: [{ messageId: "named" }],
    },
    {
      code: "// eslint-disable-next-line no-console, no-debugger -- old note\ndebugger;",
      options: [{ rules: ["no-debugger"] }],
      errors: [{ messageId: "named", data: { rule: "no-debugger" } }],
    },
    {
      code: '/* eslint max-lines: "off" */',
      options: [{ rules: ["max-lines"] }],
      errors: [{ messageId: "named" }],
    },
    { code: "/* eslint-disable */", errors: [{ messageId: "blanket" }] },
    { code: "foo(); // eslint-disable-line", errors: [{ messageId: "blanket" }] },
  ],
});

tester.run("max-lines", plugin.rules["max-lines"], {
  valid: [{ code: "a();\n\n// note\nb();\n", options: [{ max: 2, step: 2 }] }],
  invalid: [
    {
      code: "a();\nb();\nc();\n",
      options: [{ max: 2, step: 2 }],
      errors: [{ messageId: "exceed", data: { actual: 3, max: 2, step: 2 }, line: 3 }],
    },
    {
      // One problem for each started step, so a suppressed count caps the size.
      code: "a();\nb();\nc();\n// note\nd();\ne();\n",
      options: [{ max: 2, step: 2 }],
      errors: [
        { messageId: "exceed", line: 3 },
        { messageId: "exceed", line: 6 },
      ],
    },
  ],
});

tester.run("max-lines-warning", plugin.rules["max-lines-warning"], {
  valid: [{ code: "a();\n\n// note\n/* block\n note */\nb();\n", options: [{ max: 2 }] }],
  invalid: [
    {
      code: "a();\nb(); // trailing comment counts as code\nc();\n",
      options: [{ max: 2 }],
      errors: [{ messageId: "exceed", data: { actual: 3, max: 2 }, line: 3 }],
    },
  ],
});

function lint(code, filename = "src/a.ts") {
  const linter = new Linter({ configType: "flat" });
  return linter.verify(
    code,
    [{ files: ["**/*.ts"], languageOptions: { parser: tseslint.parser } }, ...guards],
    filename
  );
}

describe("guards config", () => {
  it("fails a file over 1000 lines of code and warns over 500, not counting blanks or comments", () => {
    const body = (n) =>
      Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const padding = "\n\n// comment\n".repeat(600);

    const at600 = lint(body(600) + padding);
    assert.deepEqual(
      at600.map((m) => [m.ruleId, m.severity]),
      [["corvo-guards/max-lines-warning", 1]]
    );
    const at1001 = lint(body(1001));
    assert.deepEqual(at1001.map((m) => [m.ruleId, m.severity]).sort(), [
      ["corvo-guards/max-lines", 2],
      ["corvo-guards/max-lines-warning", 1],
    ]);
  });

  it("adds a max-lines error for every further 100 lines, so an over-long file cannot grow unseen", () => {
    const body = (n) =>
      Array.from({ length: n }, (_, i) => `export const v${i} = ${i};`).join("\n");
    const errors = (n) => lint(body(n)).filter((m) => m.ruleId === "corvo-guards/max-lines").length;

    assert.deepEqual([1000, 1001, 1100, 1101, 1846, 4846].map(errors), [0, 1, 1, 2, 9, 39]);
  });

  it("leaves generated files out of the size rules", () => {
    const body = Array.from({ length: 1001 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    assert.deepEqual(lint(body, "src/generated/schema.ts"), []);
  });

  it("keeps the guard report when a blanket disable tries to switch it off", () => {
    const messages = lint('/* eslint-disable */\nvi.mock("./store");\n// fixes #12\n');
    assert.deepEqual(
      messages.filter((m) => m.ruleId).map((m) => m.ruleId),
      ["corvo-guards/no-guard-disable"]
    );
  });

  it("guards the size rules against a disable comment", () => {
    assert.ok(GUARDED_RULES.includes("corvo-guards/max-lines"));
    const messages = lint("/* eslint-disable corvo-guards/max-lines -- too long */\na();\n");
    assert.deepEqual(
      messages.filter((m) => m.ruleId).map((m) => m.ruleId),
      ["corvo-guards/no-guard-disable"]
    );
  });

  it("keeps the guard report when the disable names the guard itself", () => {
    const messages = lint(
      'vi.mock("./store"); // eslint-disable-line corvo-guards/no-internal-vi-mock, corvo-guards/no-guard-disable'
    );
    assert.deepEqual(
      messages.filter((m) => m.ruleId).map((m) => m.ruleId),
      ["corvo-guards/no-guard-disable", "corvo-guards/no-guard-disable"]
    );
  });
});
