import { RuleTester } from "eslint";
import tseslint from "typescript-eslint";
import { describe, it } from "vitest";

import corvoCopy from "./corvo-copy.mjs";

RuleTester.describe = describe;
RuleTester.it = it;
RuleTester.itOnly = it.only;

const tester = new RuleTester({
  languageOptions: {
    parser: tseslint.parser,
    parserOptions: { ecmaFeatures: { jsx: true } },
  },
});

const { rules } = corvoCopy;

tester.run("no-dash", rules["no-dash"], {
  valid: [
    "const el = <p className=\"before:content-['—']\">Saved</p>;",
    'console.log("retrying — attempt 2");',
  ],
  invalid: [
    {
      code: 'toast("Saved — the next run uses it");',
      errors: [{ messageId: "em" }],
    },
    {
      code: 'const note = "Streaming off – resume it";',
      errors: [{ messageId: "en" }],
    },
  ],
});

tester.run("no-three-dots", rules["no-three-dots"], {
  valid: ["const el = <Button>Stopping…</Button>;"],
  invalid: [
    {
      code: "const label = `${title.slice(0, 40)}...`;",
      errors: [{ messageId: "dots" }],
    },
  ],
});

tester.run("no-all-caps-text", rules["no-all-caps-text"], {
  valid: ['const STATE = "RUNNING";', "const el = <p>3 PRs and 2 IDs</p>;"],
  invalid: [
    {
      code: 'const NAV = [{ label: "CONFIG" }];',
      errors: [{ messageId: "caps", data: { words: "CONFIG" } }],
    },
    {
      code: 'const el = <p>{ok ? "STREAMING" : "NOT STREAMING"}</p>;',
      errors: [{ messageId: "caps" }, { messageId: "caps" }],
    },
    {
      code: 'const el = <Button disabledReason="ADMINS ONLY">Save</Button>;',
      errors: [{ messageId: "caps", data: { words: "ADMINS ONLY" } }],
    },
  ],
});

tester.run("no-title-case-label", rules["no-title-case-label"], {
  valid: [
    "const el = <Button>Back to Integrations</Button>;",
    "const el = <p>Save Changes</p>;",
    "const el = <Button>Fix proposed: Review</Button>;",
  ],
  invalid: [
    {
      code: 'const el = <Button>{"Bind & Verify"}</Button>;',
      errors: [{ messageId: "title" }],
    },
    {
      code: 'const el = <Button aria-label="Close Dialog" />;',
      errors: [{ messageId: "title" }],
    },
    {
      code: "const el = <Button>Corvo Settings Page</Button>;",
      errors: [{ messageId: "title" }],
    },
    {
      code: 'const el = <IconButton label="More Actions" />;',
      errors: [{ messageId: "title" }],
    },
    {
      code: 'const SHELL = { help: "Keyboard Shortcuts" };',
      options: [{ allStrings: true }],
      errors: [{ messageId: "title" }],
    },
  ],
});

tester.run("no-banned-class", rules["no-banned-class"], {
  valid: [
    'const el = <p className="text-caption text-fg-3">Settings</p>;',
    'const label = "eyebrow";',
  ],
  invalid: [
    {
      code: 'const el = <span className="eyebrow">settings</span>;',
      errors: [{ messageId: "banned" }],
    },
    {
      code: 'const el = <span className={cn("md:eyebrow", x)}>a</span>;',
      errors: [{ messageId: "banned" }],
    },
  ],
});

tester.run("no-locale-format", rules["no-locale-format"], {
  valid: [
    "const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;",
    "const when = formatDateTime(iso, zone);",
  ],
  invalid: [
    {
      code: "const d = new Date(x).toLocaleDateString();",
      errors: [{ messageId: "locale" }],
    },
    {
      code: "const f = new Intl.DateTimeFormat('en-US', { timeZone });",
      errors: [{ messageId: "locale" }],
    },
    {
      code: "const n = new Intl.NumberFormat('en-US').format(1930);",
      errors: [{ messageId: "locale" }],
    },
  ],
});

tester.run("no-banned-words", rules["no-banned-words"], {
  valid: ["const el = <p>Status: running in us-central1</p>;"],
  invalid: [
    {
      code: 'const el = <p>{failed ? "Something went wrong" : null}</p>;',
      errors: [{ messageId: "banned", data: { phrase: "Something went wrong" } }],
    },
    {
      code: 'const STEP = { description: "Please pick a project." };',
      errors: [{ messageId: "banned", data: { phrase: "Please" } }],
    },
    {
      code: "const el = <p>Let’s connect Google Cloud.</p>;",
      errors: [{ messageId: "banned", data: { phrase: "Let's" } }],
    },
  ],
});

tester.run("no-exclamation", rules["no-exclamation"], {
  valid: [
    "const el = <p>Saved.</p>;",
    "const el = <code>!important</code>;",
    'const shebang = "#!/bin/bash";',
  ],
  invalid: [
    {
      code: "const el = <p>All set!</p>;",
      errors: [{ messageId: "bang" }],
    },
  ],
});

tester.run("no-toast-error", rules["no-toast-error"], {
  valid: ['toast("Cleared", { action });'],
  invalid: [
    {
      code: 'toast.error("Could not save.");',
      errors: [{ messageId: "toast" }],
    },
  ],
});

tester.run("no-separator", rules["no-separator"], {
  valid: [
    'const href = "/" + slug;',
    'const pattern = "a|b";',
    // A count against its limit keeps its slash.
    'const count = "1,240 / 8,192";',
    "const count = `${n} / ${max}`;",
    "const el = <p>{n} / 8,192</p>;",
    'const el = <p>{used}{" / "}{limit}</p>;',
    "const el = <p>{n}{`/`}{m}</p>;",
    // A form control's value is data.
    'const el = <input value="a | b" />;',
    'export const metadata = { title: "Changelog · Corvo" };',
    "export async function generateMetadata() { return { title: `${name} · Corvo` }; }",
  ],
  invalid: [
    {
      // A kit component's value is words on screen.
      code: 'const el = <DetailRow label="Alert streaming" value="On · last alert 09:39" />;',
      errors: [{ messageId: "separator" }],
    },
    {
      code: "const el = <span>{a}<span>/</span>{b}</span>;",
      errors: [{ messageId: "separator" }],
    },
    {
      code: 'const el = <p>{a}{show && "|"}{b}</p>;',
      errors: [{ messageId: "separator" }],
    },
    {
      code: 'const el = <p>{"acme"} / {"Corvo"}</p>;',
      errors: [{ messageId: "separator" }],
    },
    {
      code: "const el = <p>acme|repo</p>;",
      errors: [{ messageId: "separator" }],
    },
    {
      code: 'function Row() { const metadata = "acme · 1 repo"; return <p>{metadata}</p>; }',
      errors: [{ messageId: "separator" }],
    },
    {
      code: 'const label = "prod-1 / 8 services";',
      errors: [{ messageId: "separator" }],
    },
  ],
});
