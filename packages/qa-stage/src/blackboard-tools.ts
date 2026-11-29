import { z } from "zod";
import { blackboardToolNames } from "@corvo/qa-engine/protocol";
import { MAX_BLACKBOARD_VARS, MAX_FLOW_TEXT_CHARS } from "./tool-limits";
import type { ToolCommand, ToolOutput } from "./surface-adapter";

// Matches the `{{vars.<actor>.<name>}}` path segments a flow can reference.
const name = z.string().regex(/^[A-Za-z_][\w-]*$/, "Expected a variable or signal name");

// Each actor writes only its own vars; any actor can read them. The conductor follows the
// same writes and signals through the tools' action events, which carry the trusted actor.
export function blackboardTools(): ToolCommand[] {
  const vars = new Map<string, Map<string, string>>();
  const setVar: ToolCommand<{ name: string; value: string }> = {
    name: blackboardToolNames[0],
    description:
      "Save a value on the shared blackboard under your actor, for later steps and other actors",
    scope: "actor",
    inputSchema: z.strictObject({ name, value: z.string().max(MAX_FLOW_TEXT_CHARS) }),
    execute: async ({ name, value }, { actor }): Promise<ToolOutput> => {
      const own = vars.get(actor) ?? new Map<string, string>();
      if (!own.has(name) && own.size >= MAX_BLACKBOARD_VARS)
        return {
          data: {},
          error: { code: "too_many_vars", message: "Too many variables for this actor" },
        };
      own.set(name, value);
      vars.set(actor, own);
      return { data: { actor, name } };
    },
  };
  const getVar: ToolCommand<{ actor?: string; name: string }> = {
    name: blackboardToolNames[1],
    description:
      "Read a value from the shared blackboard; omit actor to read your own, or name another actor",
    scope: "actor",
    inputSchema: z.strictObject({ actor: z.string().min(1).optional(), name }),
    execute: async ({ actor, name }, context): Promise<ToolOutput> => {
      const owner = actor ?? context.actor;
      const value = vars.get(owner)?.get(name);
      return value === undefined
        ? { data: {}, error: { code: "not_found", message: "Variable is not set" } }
        : { data: { actor: owner, name, value } };
    },
  };
  const sendSignal: ToolCommand<{ name: string }> = {
    name: blackboardToolNames[2],
    description:
      "Send a named signal so actors waiting for it can continue; it stays sent for the rest of the run",
    scope: "actor",
    inputSchema: z.strictObject({ name }),
    execute: async ({ name }, { actor }) => ({ data: { signal: `${actor}.${name}` } }),
  };
  return [setVar, getVar, sendSignal] as ToolCommand[];
}
