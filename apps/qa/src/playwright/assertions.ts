import { z } from "zod";
import { literal, roleLocator } from "./actions";

const segment = z.discriminatedUnion("by", [
  z.strictObject({ by: z.literal("role"), role: z.string(), name: z.string().optional() }),
  z.strictObject({ by: z.literal("text"), text: z.string() }),
  z.strictObject({ by: z.literal("css"), selector: z.string().min(1) }),
  z.strictObject({ by: z.literal("first") }),
]);
const base = {
  requirements: z.array(z.string()).min(1),
  after: z.number().int().nonnegative(),
  not: z.boolean().optional(),
};
export const assertionSchema = z.discriminatedUnion("target", [
  z.strictObject({
    ...base,
    target: z.literal("locator"),
    locator: z.array(segment).min(1),
    matcher: z.enum([
      "visible",
      "inViewport",
      "hidden",
      "text",
      "containsText",
      "textPattern",
      "value",
      "attribute",
      "count",
      "checked",
      "enabled",
    ]),
    value: z.union([z.string(), z.number()]).optional(),
    attribute: z.string().optional(),
  }),
  z.strictObject({
    ...base,
    target: z.literal("url"),
    matcher: z.literal("equals"),
    value: z.string().startsWith("/"),
  }),
  z.strictObject({
    ...base,
    target: z.enum(["scrollY", "windows", "submissions", "media"]),
    matcher: z.literal("equals"),
    value: z.number(),
  }),
  z.strictObject({
    ...base,
    target: z.literal("bottom"),
    matcher: z.literal("equals"),
    value: z.boolean(),
  }),
  z.strictObject({
    ...base,
    target: z.enum(["navigation", "clicks"]),
    matcher: z.enum(["includes", "includesPattern", "excludes", "excludesPattern"]),
    value: z.string(),
  }),
]);
export const answerSchema = z.strictObject({
  steps: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string().min(1).max(80),
      assertions: z.array(assertionSchema),
    })
  ),
  unmapped: z.array(z.string()),
});
export function renderAssertion(a: z.infer<typeof assertionSchema>) {
  const v = typeof a.value === "string" ? literal(a.value) : JSON.stringify(a.value);
  const neg = a.not ? ".not" : "";
  if (a.target === "locator") {
    let loc = "page";
    if (!a.locator?.length || a.locator[0]?.by === "first") throw new Error("Missing locator");
    for (const s of a.locator) {
      if (s.by === "role")
        loc =
          s.name === undefined
            ? `${loc}.getByRole(${literal(s.role)})`
            : roleLocator(loc, s.role, s.name);
      if (s.by === "text") loc += `.getByText(${literal(s.text)}, { exact: true })`;
      if (s.by === "css") loc += `.locator(${literal(s.selector)})`;
      if (s.by === "first") loc += ".first()";
    }
    const bare = {
      visible: "toBeVisible",
      inViewport: "toBeInViewport",
      hidden: "toBeHidden",
      checked: "toBeChecked",
      enabled: "toBeEnabled",
    } as const;
    if (a.matcher in bare)
      return `await expect(${loc})${neg}.${bare[a.matcher as keyof typeof bare]}();`;
    const args = {
      attribute: "toHaveAttribute",
      value: "toHaveValue",
      text: "toHaveText",
      textPattern: "toHaveText",
      containsText: "toContainText",
      count: "toHaveCount",
    } as const;
    if (!(a.matcher in args) || v === undefined || (a.matcher === "attribute" && !a.attribute))
      throw new Error("Invalid locator matcher or missing expected value");
    const value = a.matcher === "textPattern" ? `new RegExp(${v})` : v;
    return `await expect(${loc})${neg}.${args[a.matcher as keyof typeof args]}(${a.matcher === "attribute" ? literal(a.attribute!) + ", " : ""}${value});`;
  }
  if (
    a.target === "url" &&
    a.matcher === "equals" &&
    typeof a.value === "string" &&
    a.value.startsWith("/") &&
    !a.value.startsWith("//")
  )
    return `await expect(page)${neg}.toHaveURL(new URL(${v}, baseURL).href);`;
  const reads = {
    scrollY: "page.evaluate(() => window.scrollY)",
    bottom:
      "page.evaluate(() => scrollY + innerHeight >= document.documentElement.scrollHeight - 1)",
    windows: "observed.windows",
    navigation: "observed.navigation",
    clicks: "observed.clicks",
    submissions: "observed.submissions",
    media: "observed.media",
  };
  if (a.target === "url" || v === undefined) throw new Error("Expected a concrete value");
  const subject = `expect.poll(() => ${reads[a.target]})`;
  if (a.matcher === "equals") return `await ${subject}${neg}.toEqual(${v});`;
  const negative = a.matcher.startsWith("excludes") !== !!a.not ? ".not" : "";
  if (a.matcher.endsWith("Pattern"))
    return `await ${subject}${negative}.toEqual(expect.arrayContaining([expect.stringMatching(new RegExp(${v}))]));`;
  return `await ${subject}${negative}.toContain(${v});`;
}
