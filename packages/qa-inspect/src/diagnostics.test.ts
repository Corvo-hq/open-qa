import { expect, it } from "vitest";
import { environmentPresence, doctorSummarySchema, LOCAL_CAPABILITIES } from "./diagnostics";

it("distinguishes unreadable presence from missing and never includes values or derived metadata", () => {
  expect(environmentPresence().every((item) => item.state === "unknown")).toBe(true);
  const presence = environmentPresence({
    QA_LITELLM_API_KEY: "secret-value",
    UNLISTED_SECRET: "hidden",
  });
  expect(presence.find((item) => item.key === "QA_LITELLM_API_KEY")?.state).toBe("set");
  expect(presence.find((item) => item.key === "QA_RESOURCES")?.state).toBe("missing");
  expect(JSON.stringify(presence)).not.toMatch(/secret-value|hidden|length|hash|suffix/);
});
it("projects only safe fields and rejects unsupported versions and inconsistent checks", () => {
  const value = {
    schemaVersion: 1,
    source: "local-cli",
    projectId: "demo",
    target: "local",
    capturedAt: "2026-10-25T00:00:00.000Z",
    timeZone: "Asia/Taipei",
    presence: [],
    checks: [],
    supported: LOCAL_CAPABILITIES,
    secret: "hidden",
  };
  expect(doctorSummarySchema.parse(value)).not.toHaveProperty("secret");
  expect(doctorSummarySchema.safeParse({ ...value, schemaVersion: 2 }).success).toBe(false);
  expect(
    doctorSummarySchema.safeParse({
      ...value,
      checks: [{ id: "login", status: "passed", checkedAt: null }],
    }).success
  ).toBe(false);
});
