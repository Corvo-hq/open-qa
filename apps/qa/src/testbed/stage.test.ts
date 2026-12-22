import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { JsonObject } from "@corvo/qa-engine/protocol";
import { startTestbed } from "../../testbed/server";
import { startTestStage, tools } from "./stage";

let site: Awaited<ReturnType<typeof startTestbed>> | undefined;
let stage: Awaited<ReturnType<typeof startTestStage>> | undefined;

beforeEach(async () => {
  site = await startTestbed();
  stage = await startTestStage(site.origin);
}, 20000);
afterEach(async () => {
  try {
    await stage?.close();
  } finally {
    await site?.close();
  }
  stage = undefined;
  site = undefined;
});
async function open(path: string, view = "main", extra: JsonObject = {}) {
  await stage!.client.openView({
    actor: "alice",
    view,
    type: "page",
    url: `${site!.origin}${path}`,
    ...extra,
  });
}
async function call(name: string, args: JsonObject = {}, view = "main") {
  return stage!.call(name, { view, ...args });
}
async function data(name: string, args: JsonObject = {}, view = "main") {
  const { result } = await call(name, args, view);
  expect(result.ok, JSON.stringify(result)).toBe(true);
  if (!result.ok) throw new Error("Expected successful tool result");
  return result.data;
}
async function ref(name: string, view = "main") {
  const snapshot = await data("view_snapshot", {}, view);
  const line = String(snapshot.text)
    .split("\n")
    .find((line) => line.includes(`"${name}"`));
  expect(line, `Missing snapshot target: ${name}`).toBeDefined();
  const value = line?.match(/\[ref=([^\]]+)\]/)?.[1];
  if (!value) throw new Error(`Missing ref: ${name}`);
  return value;
}
async function click(name: string, view = "main") {
  return data("web_click", { ref: await ref(name, view) }, view);
}

describe("testbed through the real stage CLI and HTTP/MCP", () => {
  it("covers discovery, observation, forms, navigation and actor-token masking", async () => {
    const listed = await stage!.rpc("tools/list");
    expect(listed.tools!.map((tool) => tool.name).sort()).toEqual([...tools].sort());
    await open("/form.html");
    const views = await stage!.call("view_list");
    expect(views.result).toMatchObject({
      ok: true,
      data: { views: [expect.objectContaining({ view: "main" })] },
    });
    await data("web_fill", { ref: await ref("Name"), value: "Alice" });
    await data("web_press", { ref: await ref("Name"), key: "End" });
    await data("web_select", { ref: await ref("Color"), values: ["blue"] });
    const password = stage!.actorTokens.alice;
    await data("web_fill", { ref: await ref("Password"), value: password });
    await click("Sign in");
    await data("web_wait_for", { text: "Signed in as Alice (blue)" });
    expect((await data("view_text")).text).toContain("Signed in as Alice (blue)");
    const image = await call("view_screenshot");
    expect(image.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })])
    );
    const block = image.content.find((item) => item.type === "image");
    if (block?.type !== "image") throw new Error("Missing screenshot image");
    expect(Buffer.from(block.data, "base64").subarray(1, 4).toString()).toBe("PNG");
    await data("web_goto", { url: `${site!.origin}/moving.html` });
    await data("web_back");
    expect((await data("view_snapshot")).text).toContain("Sign in");
    await data("web_reload");
    await data("web_wait_for", { ref: await ref("Sign in") });
    const events = await stage!.events();
    expect(JSON.stringify(events)).not.toContain(password);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "action",
          tool: "web_fill",
          args: { view: "main", ref: expect.any(String), value: "***" },
        }),
      ])
    );
    const action = events.find((event) => event.kind === "action" && event.tool === "web_click");
    expect(action).toMatchObject({
      actor: "alice",
      by: "agent",
      ok: true,
      target: { layer: "semantic", name: "Sign in" },
      shot: expect.any(String),
      beforeShot: expect.any(String),
    });
    if (action?.kind !== "action" || !action.shot) throw new Error("Missing action screenshot");
    expect((await readFile(join(stage!.directory, action.shot))).subarray(1, 4).toString()).toBe(
      "PNG"
    );
  }, 20000);

  it("keeps a semantic ref usable after the button moves and records changed coordinates", async () => {
    await open("/moving.html");
    const moving = await ref("Moving target");
    await data("web_click", { ref: moving });
    await click("Move target");
    await data("web_click", { ref: moving });
    await data("web_wait_for", { text: "Target clicks: 2" });
    const actions = (await stage!.events()).filter(
      (event) =>
        event.kind === "action" &&
        event.tool === "web_click" &&
        event.target?.layer === "semantic" &&
        event.target.name === "Moving target"
    );
    expect(actions).toHaveLength(2);
    const points = actions.map((event) =>
      event.kind === "action" && event.target?.layer === "semantic" ? event.target.point : undefined
    );
    expect(points[0]).toBeDefined();
    expect(points[1]).toBeDefined();
    expect(points[0]).not.toEqual(points[1]);
  }, 20000);

  it("waits for delayed content, scrolls new batches and reports an unmoving scroll", async () => {
    await open("/loading.html");
    await click("Load delayed content");
    await data("web_wait_for", { text: "Delayed content ready" });
    await data("web_scroll", { deltaY: 1800 });
    await data("web_wait_for", { text: "Batch 2 ready" });
    await data("web_scroll", { deltaY: 2200, targetRef: await ref("Load more") });
    await data("web_wait_for", { text: "All batches loaded" });
    await data("web_scroll", { deltaY: -10000 });
    expect((await call("web_scroll", { deltaY: -1000 })).result).toMatchObject({
      ok: false,
      error: { code: "pixel_fallback_required" },
    });
  }, 20000);

  it("shares server state across managed views and closes the child with its owner", async () => {
    await open("/shared.html");
    await data("web_wait_for", { text: "Item exists" });
    await data("web_open_window", { newView: "second", url: `${site!.origin}/shared.html` });
    await data("web_wait_for", { text: "Item exists" }, "second");
    await click("Delete item");
    await data("web_wait_for", { text: "Item deleted" });
    expect((await data("view_text", {}, "second")).text).toContain("Item exists");
    await click("Refresh item", "second");
    await data("web_wait_for", { text: "Item deleted" }, "second");
    expect((await stage!.call("view_text", { view: "second" }, "bob")).result.ok).toBe(false);
    await stage!.client.closeView({ view: "main" });
    expect((await call("view_snapshot")).result.ok).toBe(false);
    expect((await call("view_snapshot", {}, "second")).result.ok).toBe(false);
  }, 20000);

  it("loads cookie and localStorage authentication without leaking state into new views or logs", async () => {
    const storageState = {
      cookies: [
        {
          name: "session",
          value: "fixture-cookie",
          domain: "127.0.0.1",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: false,
          sameSite: "Lax",
        },
      ],
      origins: [
        { origin: site!.origin, localStorage: [{ name: "auth", value: "fixture-storage" }] },
      ],
    };
    await open("/form.html", "main", { storageState });
    await data("web_wait_for", { text: "Stored session ready" });
    await data("web_open_window", { newView: "copy", url: `${site!.origin}/form.html` });
    await data("web_wait_for", { text: "Stored session ready" }, "copy");
    await open("/form.html", "fresh");
    expect((await data("view_text", {}, "fresh")).text).toContain("Signed out");
    const serialized = JSON.stringify(await stage!.events());
    expect(serialized).not.toContain("fixture-cookie");
    expect(serialized).not.toContain("fixture-storage");
  }, 20000);

  it("exposes the canvas fixture and rejects a stale semantic ref", async () => {
    await open("/canvas.html");
    expect((await data("view_text")).text).toContain("Canvas scenario");
    expect((await call("web_click", { ref: "e999999" })).result).toMatchObject({
      ok: false,
      error: { code: "stale_ref" },
    });
  });

  it("exposes deterministic image and console errors for future expect tools", async () => {
    await open("/errors.html");
    await click("Trigger console error");
    await data("web_wait_for", { text: "Console error emitted" });
    await data("web_wait_for", { text: "Image failed" });
  });

  it("rejects browser permission and download operations unsupported by page tools", async () => {
    await open("/dialogs.html");
    await click("Request notification permission");
    await data("web_wait_for", { text: "Permission requires desktop support" });
    expect((await call("web_goto", { url: `${site!.origin}/download.txt` })).result).toMatchObject({
      ok: false,
      error: { code: "web_action_failed" },
    });
  });

  it("rejects desktop views and step completion without an active conductor step", async () => {
    const response = await fetch(`${stage!.endpoint}/views`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${stage!.conductorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ actor: "alice", view: "desktop", type: "desktop", url: site!.origin }),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "invalid_request" } });
    for (const [name, args] of [
      ["step_done", { note: "Ready" }],
      ["step_blocked", { reason: "No active conductor step" }],
    ] as const) {
      expect((await stage!.call(name, args)).result).toMatchObject({
        ok: false,
        error: { code: "no_active_step" },
      });
    }
  }, 20000);

  it("blocks outside-origin navigation, managed windows, control views and redirect hops before requests", async () => {
    await open("/form.html");
    const outside = site!.origin.replace("127.0.0.1", "localhost");
    // Establish that the forbidden origin is reachable, so zero hits cannot mean DNS/connect failure.
    expect((await fetch(`${outside}/outside-probe`)).status).toBe(404);
    for (const [name, args] of [
      ["web_goto", { url: `${outside}/outside-goto` }],
      ["web_open_window", { newView: "outside", url: `${outside}/outside-window` }],
    ] as const) {
      expect((await call(name, args)).result).toMatchObject({
        ok: false,
        error: { code: "url_forbidden" },
      });
    }
    const response = await fetch(`${stage!.endpoint}/views`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${stage!.conductorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        actor: "alice",
        view: "outside",
        type: "page",
        url: `${outside}/outside-control`,
      }),
    });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "url_forbidden" } });
    const redirected = await fetch(`${stage!.endpoint}/views`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${stage!.conductorToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        actor: "alice",
        view: "redirect",
        type: "page",
        url: `${site!.origin}/redirect-out`,
      }),
    });
    expect(redirected.status).toBe(403);
    expect(await redirected.json()).toMatchObject({ error: { code: "url_forbidden" } });
    expect((await call("web_goto", { url: `${site!.origin}/redirect-out` })).result).toMatchObject({
      ok: false,
      error: { code: "url_forbidden" },
    });
    const hits = await (await fetch(`${site!.origin}/api/hits`)).json();
    expect(hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "/outside-probe" }),
        expect.objectContaining({ path: "/redirect-out" }),
      ])
    );
    for (const path of [
      "/outside-goto",
      "/outside-window",
      "/outside-control",
      "/outside-redirect",
    ]) {
      expect(hits).not.toContainEqual(expect.objectContaining({ path }));
    }
    expect((await stage!.call("view_list")).result).toMatchObject({
      ok: true,
      data: {
        views: [expect.objectContaining({ view: "main", url: `${site!.origin}/form.html` })],
      },
    });
    expect((await data("view_snapshot")).text).toContain("Sign in");
  }, 20000);

  it("closes unmanaged same-origin and outside-origin popups before they make requests", async () => {
    await open("/popup.html");
    for (const label of ["Same-origin", "Outside-origin"]) {
      await click(`Open ${label.toLowerCase()} popup`);
      await data("web_wait_for", { text: `${label} popup closed` });
      expect((await stage!.call("view_list")).result).toMatchObject({
        ok: true,
        data: { views: [expect.objectContaining({ view: "main" })] },
      });
    }
    const hits = await (await fetch(`${site!.origin}/api/hits`)).json();
    expect(hits).not.toContainEqual(expect.objectContaining({ path: "/popup-local" }));
    expect(hits).not.toContainEqual(expect.objectContaining({ path: "/popup-outside" }));
  }, 20000);

  it("blocks prod DELETE before it reaches shared state", async () => {
    await stage!.close();
    stage = await startTestStage(site!.origin, { target: "prod" });
    await open("/shared.html");
    await data("web_wait_for", { text: "Item exists" });
    await click("Delete item");
    await data("web_wait_for", { text: "Item request blocked" });
    expect(await (await fetch(`${site!.origin}/api/item`)).json()).toEqual({ exists: true });
    expect(await (await fetch(`${site!.origin}/api/hits`)).json()).not.toContainEqual(
      expect.objectContaining({ method: "DELETE", path: "/api/item" })
    );
  }, 20000);
});
