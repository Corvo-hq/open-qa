import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { projectEmail } from "./email-message";

it("extracts inert links and masks codes and URL credentials before rendering", () => {
  const result = projectEmail(
    JSON.parse(readFileSync(new URL("./fixtures/email-invitation.json", import.meta.url), "utf8")),
    []
  );
  const safe = JSON.stringify(result.safe);
  for (const value of [
    "654321",
    "path-secret",
    "query-secret",
    "fragment-secret",
    "evil",
    "tracker.test",
  ])
    expect(safe).not.toContain(value);
  expect(safe).toContain("•••");
  expect(result.links).toEqual([
    {
      text: "Accept & join",
      url: "https://example.test/join/path-secret?token=query-secret#fragment-secret",
    },
  ]);
  expect(result.secrets).toEqual(expect.arrayContaining(["654321"]));
});
it("rejects unsafe link schemes and strips sensitive label values", () => {
  const result = projectEmail(
    {
      id: "m",
      to: "x@example.test",
      from: "sender",
      date: 0,
      subject: "Invite",
      text: "",
      html: '<a href="javascript:alert(1)">Unsafe</a><a href="https://example.test/accept?token=secret">secret</a>',
    },
    []
  );
  expect(result.links).toHaveLength(1);
  expect(JSON.stringify(result.safe)).not.toContain("secret");
});

it("keeps ordinary words, years and URL ports out of run-wide redactions", () => {
  const result = projectEmail(
    {
      id: "m",
      to: "member@example.test",
      from: "Sample app",
      date: 1,
      subject: "Team 2026 invitation",
      text: "Hello Ben, you were sent a Sample app Invitation for members in 2026. http://localhost:3000/v?lang=en&ref=1",
      html: '<p>Hello Ben, you were sent a Sample app Invitation for members in 2026.</p><a href="http://localhost:3000/v?lang=en&ref=1">Accept invitation</a><a href="https://example.test/settings/members">Manage</a>',
    },
    []
  );
  expect(result.safe.subject).toBe("Team 2026 invitation");
  expect(result.safe.text).toContain("Hello Ben, you were sent a Sample app Invitation");
  expect(result.safe.text).toContain("in 2026.");
  for (const value of ["en", "1", "v", "members", "3000", "2026"])
    expect(result.secrets).not.toContain(value);
  const later = projectEmail(
    {
      id: "later",
      to: "member@example.test",
      from: "Sample app",
      date: 2,
      subject: "Team 2026",
      text: "Invitation sent to Ben. Sample app members use localhost:3000.",
      html: "",
    },
    result.secrets
  );
  expect(later.safe.text).toBe("Invitation sent to Ben. Sample app members use localhost:3000.");
});

it.each([
  ["abcdefghijklmnop", true],
  ["abcde1234567", true],
  ["abcde123456", false],
  ["abcdefghijkl", false],
])("registers only token-like URL components globally: %s", (token, global) => {
  const result = projectEmail(
    {
      id: "m",
      to: "member@example.test",
      from: "Sample app",
      date: 1,
      subject: "Invite",
      text: "",
      html: `<a href="https://example.test/v?token=${token}">${token}</a>`,
    },
    []
  );
  expect(result.safe.links[0]!.text).toBe("•••");
  expect(result.secrets.includes(token)).toBe(global);
});

it("recognizes numeric codes by context without treating unrelated numbers or URL digits as codes", () => {
  const result = projectEmail(
    {
      id: "m",
      to: "member@example.test",
      from: "Sample app",
      date: 1,
      subject: "654321 sign-in",
      html: "",
      text: "Team 2026 has 123456 members. Your code is 4567. 驗證碼：765432。 Visit http://localhost:3000/888888?code=999999",
    },
    []
  );
  expect(result.secrets).toEqual(expect.arrayContaining(["654321", "4567", "765432"]));
  for (const value of ["2026", "123456", "3000", "888888", "999999"])
    expect(result.secrets).not.toContain(value);
  expect(result.safe.text).toContain("Team 2026 has 123456 members.");
  expect(result.safe.text).not.toContain("4567");
  expect(result.safe.text).not.toContain("765432");
});
