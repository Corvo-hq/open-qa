import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { describe, expect, it } from "vitest";

import corvoDesign, { parseClass } from "./corvo-design.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const { rules } = corvoDesign;

describe("parseClass", () => {
  it("separates variants, the utility and its modifier", () => {
    expect(parseClass("md:hover:bg-bg-muted/50")).toEqual({
      variants: ["md", "hover"],
      utility: "bg-bg-muted",
    });
    expect(parseClass("[&_svg:not([class*='size-'])]:size-4")).toEqual({
      variants: ["[&_svg:not([class*='size-'])]"],
      utility: "size-4",
    });
    expect(parseClass("text-danger!").utility).toBe("text-danger");
    expect(parseClass("text-[12px]/[18px]").utility).toBe("text-[12px]");
  });
});

tester.run("no-case-class", rules["no-case-class"], {
  valid: [],
  invalid: [
    {
      code: 'const el = <span className="font-mono uppercase">a</span>;',
      errors: [{ messageId: "banned", data: { token: "uppercase" } }],
    },
    {
      code: 'const LABEL = "text-caption tracking-[0.08em]";',
      errors: [{ messageId: "banned" }],
    },
  ],
});

tester.run("type-scale", rules["type-scale"], {
  valid: ['const el = <p className="text-small text-fg-2">a</p>;'],
  invalid: [
    {
      code: 'const el = <p className="md:text-[13.5px] text-fg">a</p>;',
      errors: [{ messageId: "banned", data: { token: "md:text-[13.5px]" } }],
    },
    {
      code: 'const TONE = { title: "text-2xl font-semibold" };',
      errors: [{ messageId: "banned" }],
    },
  ],
});

tester.run("no-raw-colour", rules["no-raw-colour"], {
  valid: [
    'const el = <p className="bg-[color-mix(in_srgb,var(--accent)_88%,var(--canvas))]">a</p>;',
    'const el = <svg fill="currentColor" />;',
    "const el = <p style={{ width: 120 }}>a</p>;",
  ],
  invalid: [
    {
      code: 'const el = <p className="bg-[#7f9bdc]">a</p>;',
      errors: [{ messageId: "banned", data: { token: "bg-[#7f9bdc]" } }],
    },
    {
      code: 'const el = <p style={{ color: "#fff" }}>a</p>;',
      errors: [{ messageId: "banned", data: { token: "#fff" } }],
    },
  ],
});

tester.run("no-motion-class", rules["no-motion-class"], {
  valid: ['el.scrollIntoView({ block: "nearest" });'],
  invalid: [
    {
      code: 'const el = <Loader2 className="h-3 w-3 animate-spin" />;',
      errors: [{ messageId: "banned", data: { token: "animate-spin" } }],
    },
    {
      code: 'el.scrollIntoView({ behavior: "smooth" });',
      errors: [{ messageId: "banned" }],
    },
  ],
});

tester.run("no-old-token", rules["no-old-token"], {
  valid: ['const el = <p className="bg-surface-2 border-hairline text-fg-3">a</p>;'],
  invalid: [
    {
      code: 'const el = <p className="bg-bg-muted">a</p>;',
      errors: [{ messageId: "banned", data: { token: "bg-bg-muted" } }],
    },
  ],
});

tester.run("no-dark-variant", rules["no-dark-variant"], {
  valid: [],
  invalid: [
    {
      code: 'const el = <img className="dark:invert" />;',
      errors: [{ messageId: "banned", data: { token: "dark:invert" } }],
    },
  ],
});

tester.run("no-success-colour", rules["no-success-colour"], {
  valid: [],
  invalid: [
    {
      code: 'const el = <p className="text-success">Connected</p>;',
      errors: [{ messageId: "banned" }],
    },
  ],
});
