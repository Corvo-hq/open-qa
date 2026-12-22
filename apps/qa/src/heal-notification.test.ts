import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { SecretRedactor } from "@corvo/qa-engine";
import { scanRunArtifacts } from "./artifact-scan";
import { healNotificationChannel, notifyHeals } from "./heal-notification";

it("uses only the operator-provided notification destination and validates it", () => {
  expect(healNotificationChannel({ QA_DISCORD_CHANNEL_ID: "999999" })).toBeUndefined();
  expect(healNotificationChannel({ QA_HEAL_DISCORD_CHANNEL_ID: "123456" })).toBe("123456");
  expect(() =>
    healNotificationChannel({ QA_HEAL_DISCORD_CHANNEL_ID: "../another-channel" })
  ).toThrow();
});

it("attaches before/after screenshots, masks notification text and suppresses mentions", async () => {
  const root = await mkdtemp(join(tmpdir(), "qa-heal-notice-"));
  try {
    await mkdir(join(root, "runs", "one", "stage", "shots"), { recursive: true });
    await writeFile(
      join(root, "runs", "one", "stage", "shots", "one.png"),
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
    );
    const send = vi.fn<typeof fetch>(async () => new Response("{}"));
    const redactor = new SecretRedactor();
    const options = {
      root,
      runId: "one",
      events: [
        {
          kind: "heal_result" as const,
          by: "conductor" as const,
          seq: 1,
          t: 0,
          actor: "visitor",
          step: "fake-discord-token",
          sourceVersion: 1,
          mode: "review" as const,
          outcome: "passed" as const,
          cache: "pending" as const,
          beforeShot: "shots/one.png",
          shot: "shots/one.png",
          beforeShotMasked: true,
          shotMasked: true,
        },
      ],
      channel: "123456",
      token: "fake-discord-token",
      redactor,
      fetch: send,
      scan: await scanRunArtifacts(root, "one", redactor),
    };
    await notifyHeals(options);
    expect(send).toHaveBeenCalledTimes(1);
    const body = send.mock.calls[0][1]!.body as FormData;
    const payload = JSON.parse(String(body.get("payload_json")));
    expect(payload.content).not.toContain("fake-discord-token");
    expect(payload.allowed_mentions).toEqual({ parse: [] });
    expect(payload.attachments).toEqual([
      { id: 0, filename: "before.png" },
      { id: 1, filename: "after.png" },
    ]);
    expect(body.get("files[0]")).toBeInstanceOf(Blob);
    expect(body.get("files[1]")).toBeInstanceOf(Blob);
    await expect(
      notifyHeals({ ...options, scan: { ...options.scan, status: "secret-leak" } })
    ).rejects.toThrow(/blocked/);
    await notifyHeals({
      ...options,
      events: [{ ...options.events[0]!, shotMasked: false, beforeShotMasked: undefined }],
    });
    const withheld = send.mock.calls[1]![1]!.body as FormData;
    expect([...withheld.keys()]).toEqual(["payload_json"]);
    expect(JSON.parse(String(withheld.get("payload_json"))).content).toMatch(
      /before: Screenshot masking unverified.*\nafter: Screenshot masking unverified/
    );
    await writeFile(join(root, "runs", "one", "stage", "shots", "one.png"), "modified");
    await expect(notifyHeals(options)).rejects.toThrow(/changed after scanning/);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
