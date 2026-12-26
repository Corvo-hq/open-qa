import { z } from "zod";
import type { RunEvent } from "@corvo/qa-engine/protocol";

type Action = Extract<RunEvent, { kind: "action" }>;
export const recordedScenario = z.strictObject({
  version: z.literal(1),
  name: z.string(),
  story: z.string(),
  start: z.url(),
  steps: z
    .array(
      z.strictObject({
        id: z.string(),
        instruction: z.string().min(1),
        checks: z.array(z.object({ type: z.string() }).catchall(z.json())),
      })
    )
    .min(1),
});
export type Step = z.infer<typeof recordedScenario>["steps"][number];
const measured = z.strictObject({
  frame: z.string(),
  count: z.number().int().nonnegative(),
  href: z.string().nullable(),
  structure: z.strictObject({ selector: z.string().min(1), heading: z.string() }).optional(),
  landmark: z.strictObject({ role: z.string(), name: z.string() }).nullable(),
});

export function literal(value: string) {
  if (/\[redacted\]|\*\*\*|\{\{\s*secrets\./i.test(value))
    throw new Error("Cannot export a redacted value");
  return value
    .split("{{run.marker}}")
    .map((s) => JSON.stringify(s))
    .join(" + marker + ")
    .replace(/^"" \+ | \+ ""$/g, "");
}
export function roleLocator(base: string, role: string, name: string) {
  return `${base}.getByRole(${literal(role)}, { name: ${literal(name)}, exact: true })`;
}
export function relativeUrl(url: string, start: string) {
  const dest = new URL(url, start);
  if (
    !["http:", "https:"].includes(dest.protocol) ||
    dest.origin !== new URL(start).origin ||
    dest.username ||
    dest.pathname.startsWith("//") ||
    dest.password
  )
    throw new Error("The recorded URL is outside the public web target");
  return dest.pathname + dest.search + dest.hash;
}
export function actionsForStep(step: Step, events: Action[], start: string) {
  const actions: {
    seq: number;
    tool: string;
    description: string;
    arrived: string;
    code: string[];
  }[] = [];
  for (const event of events) {
    if (/^view_|^step_/.test(event.tool)) continue;
    const fail = (why: string): never => {
      throw new Error(`${step.id}, action ${event.seq} (${event.tool}): ${why}`);
    };
    if (!event.ok) fail("failed action in the recording; record the intended journey again");
    const arrived = event.data?.arrivedUrl;
    if (typeof arrived !== "string")
      throw new Error(`${step.id}: missing arrivedUrl; re-record with --record-playwright`);
    const dest = relativeUrl(arrived, start);
    const code: string[] = [];
    const { args, tool } = event;
    const hit = z.object({ role: z.string(), name: z.string() }).safeParse(event.data?.hitTarget);
    const target =
      event.target?.layer === "pixel" && hit.success
        ? { layer: "semantic" as const, ...hit.data }
        : event.target;
    let description = tool;
    if (tool === "web_goto") {
      const path = relativeUrl(String(args.url), start);
      if (typeof event.data?.linkToDestination !== "boolean") fail("missing link evidence");
      if (
        actions.some((a) => ["web_click", "screen_click", "screen_double_click"].includes(a.tool))
      )
        fail("direct navigation after a click in the same step");
      {
        const clause = step.instruction
          .split(/[。；;\n]|(?<=\.)\s+/u)
          .find(
            (s) =>
              (s.match(/(?:https?:\/\/[^\s"'，。；;]+|\/[A-Za-z0-9_?&#=%./~-]*)/g) ?? []).some(
                (url) =>
                  URL.canParse(url, start) &&
                  new URL(url.replace(/[.,!?]+$/, ""), start).href === new URL(path, start).href
              ) &&
              !/\b(?:never|do not|don.t|without|avoid)\b|不(?:要|可|能|得)?(?:直接|用)|勿/i.test(
                s
              ) &&
              /web_goto|直接(?:前往|開啟|開)|(?:go|navigate|open) directly|directly (?:visit|open|navigate)/i.test(
                s
              )
          );
        if (!clause || /\bif\b|若|如果/i.test(clause))
          fail(
            "direct navigation requires an explicit, unconditional destination; an intended interaction may have been bypassed"
          );
      }
      code.push(`await page.goto(${literal(path)});`);
    } else if (tool === "web_wait_for" && typeof args.text === "string" && !args.ref) {
      code.push(
        `await page.getByText(${literal(args.text)}, { exact: true }).first().waitFor({ state: "visible" });`
      );
    } else if (tool === "web_scroll" && !args.ref && !args.targetRef) {
      code.push(`await page.mouse.wheel(${Number(args.deltaX ?? 0)}, ${Number(args.deltaY)});`);
    } else if (tool === "web_back" || tool === "web_reload")
      code.push(tool === "web_back" ? "await page.goBack();" : "await page.reload();");
    else if (
      [
        "web_click",
        "screen_click",
        "screen_double_click",
        "web_fill",
        "web_select",
        "web_press",
        "web_wait_for",
      ].includes(tool)
    ) {
      if (target?.layer !== "semantic" || !target.role)
        throw new Error(`${step.id}: missing semantic target`);
      const info = measured.safeParse(event.data?.locator);
      if (!info.success)
        throw new Error(`${step.id}: missing locator evidence; re-record with --record-playwright`);
      const { frame, count, landmark, href, structure } = info.data;
      if (frame !== "main") fail("subframe actions need an explicit frame locator");
      if (!count || (count > 1 && !landmark && !structure))
        fail("the recorded locator is ambiguous or missing");
      let scope = "page";
      if (count > 1 && landmark) scope = roleLocator("page", landmark.role, landmark.name);
      else if (count > 1 && structure) {
        scope = `page.locator(${literal(structure.selector)})`;
        if (structure.heading)
          scope += `.filter({ has: ${roleLocator("page", "heading", structure.heading)} })`;
      }
      const locator = roleLocator(scope, target.role, target.name ?? "");
      description = `${tool} ${target.role} ${target.name ?? ""}`;
      if (tool === "screen_double_click") code.push(`await ${locator}.dblclick();`);
      if (tool === "web_click" || tool === "screen_click") code.push(`await ${locator}.click();`);
      if (tool === "web_fill") code.push(`await ${locator}.fill(${literal(String(args.value))});`);
      if (tool === "web_press") code.push(`await ${locator}.press(${literal(String(args.key))});`);
      if (tool === "web_select")
        code.push(
          `await ${locator}.selectOption([${z.array(z.string()).parse(args.values).map(literal).join(", ")}]);`
        );
      if (tool === "web_wait_for") code.push(`await ${locator}.waitFor({ state: "visible" });`);
      if (["web_click", "screen_click", "screen_double_click"].includes(tool) && href !== null) {
        const before = event.data?.beforeUrl;
        if (typeof before !== "string" && !href.startsWith("/") && !URL.canParse(href))
          fail("relative link lacks its recorded base URL; re-record");
        if (relativeUrl(href, typeof before === "string" ? before : start) !== dest)
          fail("the link destination differs from the URL reached; review the recording");
        code.push(`await expect(page).toHaveURL(new URL(${literal(dest)}, baseURL).href);`);
      }
    } else fail("unsupported action; no coordinate or guessed fallback");
    actions.push({ seq: event.seq, tool, description, arrived, code });
  }
  return actions;
}
