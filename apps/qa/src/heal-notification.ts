import { ArtifactReader } from "@corvo/qa-inspect/server";
import { createHash } from "node:crypto";
import type { RunEvent } from "@corvo/qa-engine/protocol";
import type { SecretRedactor } from "@corvo/qa-engine";
import type { ArtifactScan } from "./artifact-scan";
import { z } from "zod";

export function healNotificationChannel(env: NodeJS.ProcessEnv): string | undefined {
  return z
    .string()
    .regex(/^\d{5,30}$/, "Invalid QA_HEAL_DISCORD_CHANNEL_ID")
    .optional()
    .parse(env.QA_HEAL_DISCORD_CHANNEL_ID);
}

export async function notifyHeals(options: {
  root: string;
  runId: string;
  events: readonly Extract<RunEvent, { kind: "heal_result" }>[];
  channel: string;
  token: string;
  redactor: SecretRedactor;
  scan: ArtifactScan;
  fetch?: typeof fetch;
}) {
  if (options.scan.status !== "passed") throw new Error("Heal artifact sharing is blocked");
  if (!/^\d{5,30}$/.test(options.channel)) throw new Error("Invalid Discord channel");
  options.redactor.add([options.token]);
  const artifacts = new ArtifactReader(options.root);
  for (const event of options.events) {
    const form = new FormData();
    const attachments: { id: number; filename: string }[] = [];
    const warnings: string[] = [];
    for (const [label, path, masked] of [
      ["before", event.beforeShot, event.beforeShotMasked],
      ["after", event.shot, event.shotMasked],
    ] as const) {
      if (!path || !/^shots\/[a-zA-Z0-9_-]+\.png$/.test(path)) continue;
      if (masked !== true) {
        warnings.push(`${label}: Screenshot masking unverified. See the local report.`);
        continue;
      }
      const bytes = await artifacts.read(`runs/${options.runId}/stage/${path}`, 4 * 1024 * 1024);
      if (createHash("sha256").update(bytes).digest("hex") !== options.scan.files[`stage/${path}`])
        throw new Error("Heal screenshot changed after scanning");
      if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])))
        throw new Error("Invalid heal screenshot");
      const id = attachments.length;
      attachments.push({ id, filename: `${label}.png` });
      form.set(
        `files[${id}]`,
        new Blob([new Uint8Array(bytes)], { type: "image/png" }),
        `${label}.png`
      );
    }
    form.set(
      "payload_json",
      JSON.stringify({
        content: options.redactor.text(
          `QA self-heal ${event.outcome}: ${event.step}\nRun: ${options.runId}\nMode: ${event.mode}; cache: ${event.cache}${event.cacheId ? `\nReview: ${event.cacheId}` : ""}` +
            warnings.map((line) => "\n" + line).join("")
        ),
        allowed_mentions: { parse: [] },
        attachments,
      })
    );
    const response = await (options.fetch ?? fetch)(
      `https://discord.com/api/v10/channels/${options.channel}/messages`,
      {
        method: "POST",
        headers: { authorization: `Bot ${options.token}` },
        body: form,
        signal: AbortSignal.timeout(15000),
        redirect: "error",
      }
    );
    // Never include the response body: Discord diagnostics can echo private payloads.
    if (!response.ok) throw new Error("Discord heal notification failed");
  }
}
