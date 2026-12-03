import { expect, it } from "vitest";
import { parseFlow, defineFlow, FLOW_SCHEMA_VERSION } from "./flow";
import { compile } from "./compile";
import { leaseVariables } from "./lease-variables";
import { classificationRecordSchema, failureCategorySchema } from "./protocol/classification";
import { createClassificationRegistry } from "./classification-registry";

it("accepts neutral declarative/TS flow inputs", () => {
  const flow = parseFlow(
    defineFlow({
      key: "compat.signin",
      name: "Sign in",
      story: "Check account",
      tier: "T2",
      actors: { visitor: { lease: "app-user", views: ["web"] } },
      views: { web: { surface: "web" } },
      steps: [
        {
          actor: "visitor",
          do: "Use {{lease.appUser}}",
          expect: [{ "web.visible": { text: "{{lease.app-user.email}}" } }],
        },
      ],
    })
  );
  expect(FLOW_SCHEMA_VERSION).toBe(2);
  expect(flow.actors?.visitor?.lease).toBe("app-user");
  expect(flow.views?.web?.surface).toBe("web");
  expect(() => compile(flow)).not.toThrow();
  const variables = leaseVariables({
    id: "lease",
    runId: "run",
    actor: "visitor",
    resources: {},
    expiresAt: 100,
    allocations: [
      {
        actor: "visitor",
        kind: "app-user",
        resource: "account-1",
        value: { email: "user@example.test", password: "private" },
      },
    ],
  });
  expect(variables).toEqual({
    "app-user": { email: "user@example.test" },
    appUser: "user@example.test",
  });
});

it("reads historical categories as recorded and checks active membership at writes", () => {
  const prediction = {
    category: "product-bug",
    confidence: 1,
    reason: "Mismatch",
    source: "model",
  };
  const record = classificationRecordSchema.parse({
    classification: prediction,
    labels: [
      {
        category: "product-bug",
        reason: "Confirmed",
        modifiedBy: "reviewer",
        modifiedAt: 1,
        predicted: prediction,
      },
    ],
  });
  expect(record.classification?.category).toBe("product-bug");
  expect(record.labels[0]?.predicted?.category).toBe("product-bug");
  expect(record.labels[0]?.category).toBe("product-bug");
  for (const category of ["product_bug", "product-bug-extra"]) {
    expect(failureCategorySchema.parse(category)).toBe(category);
    expect(() =>
      createClassificationRegistry().forProject("local").requireCategory(category)
    ).toThrow(/unknown/);
  }
  for (const value of [{}, null])
    expect(failureCategorySchema.safeParse(value).success).toBe(false);
});
