import { describe, expect, it } from "vitest";
import { startTestbed } from "./server";

describe("testbed server", () => {
  it("isolates server state per instance and keeps all fixture resources local", async () => {
    const first = await startTestbed();
    const second = await startTestbed();
    try {
      expect(first.origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const index = await (await fetch(first.origin)).text();
      const paths = [...index.matchAll(/href="(\/[^"]+)"/g)].map((match) => match[1]!);
      for (const path of [...paths, "/app.js"]) {
        const response = await fetch(`${first.origin}${path}`);
        expect(response.status).toBe(200);
        expect(await response.text()).not.toMatch(/https?:\/\//);
      }
      await fetch(`${first.origin}/api/item`, { method: "DELETE" });
      expect(await (await fetch(`${first.origin}/api/item`)).json()).toEqual({ exists: false });
      expect(await (await fetch(`${second.origin}/api/item`)).json()).toEqual({ exists: true });
      expect((await fetch(`${first.origin}/missing-image.png`)).status).toBe(404);
      expect((await fetch(`${first.origin}/server.ts`)).status).toBe(404);
      const redirect = await fetch(`${first.origin}/redirect-out`, { redirect: "manual" });
      expect(redirect.status).toBe(302);
      expect(redirect.headers.get("location")).toBe(
        `${first.origin.replace("127.0.0.1", "localhost")}/outside-redirect`
      );
      const hits = await (await fetch(`${first.origin}/api/hits`)).json();
      expect(hits).toContainEqual(expect.objectContaining({ method: "DELETE", path: "/api/item" }));
      expect(hits).not.toContainEqual(expect.objectContaining({ path: "/api/hits" }));
      expect(await (await fetch(`${second.origin}/api/hits`)).json()).not.toContainEqual(
        expect.objectContaining({ method: "DELETE" })
      );
      const download = await fetch(`${first.origin}/download.txt`);
      expect(download.headers.get("content-disposition")).toContain('filename="testbed.txt"');
      expect(await download.text()).toContain("Testbed download");
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
    await expect(fetch(first.origin)).rejects.toThrow();
  });
});
