import { z } from "zod";
import { idSchema, observationMethods, type JsonObject } from "@corvo/qa-engine/protocol";
import { boundedToolText } from "./tool-limits";
import type { ToolCommand, ToolOutput, ViewDriver } from "./surface-adapter";

export function observationTools(
  list: (actor: string) => JsonObject[],
  driver: (view: string, actor: string) => ViewDriver
): ToolCommand[] {
  const inputSchema = z.strictObject({ view: idSchema });
  return [
    {
      name: "view_list",
      description: "List the views you can access",
      scope: "actor",
      inputSchema: z.strictObject({}),
      execute: async (_args, context) => ({ data: { views: list(context.actor) } }),
    },
    ...observationMethods.map(
      (method): ToolCommand => ({
        name: `view_${method}`,
        description:
          method === "snapshot"
            ? "Read the accessibility snapshot and element refs"
            : method === "screenshot"
              ? "See the current view image"
              : "Read visible page text",
        scope: "view",
        inputSchema,
        execute: async (_args, context): Promise<ToolOutput> => {
          const view = context.view!;
          const views = driver(view, context.actor);
          if (method === "screenshot") {
            const { coordinates, masked, ...image } = await views.screenshot(view, context);
            return { data: { ...coordinates, ...(masked !== undefined && { masked }) }, image };
          }
          return {
            data: {
              ...boundedToolText(
                z.string().parse(await views[method](view, context)),
                context.recordPlaywright
              ),
            },
          };
        },
      })
    ),
  ];
}
