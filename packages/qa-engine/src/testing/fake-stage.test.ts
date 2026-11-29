import { expect, it } from "vitest";
import type { RenderViewRequest } from "../protocol";
import { FakeStage } from "./fake-stage";

it.each(["chat", "email"] as const)(
  "pushes %s content through the fake stage lifecycle",
  async (template) => {
    const stage = new FakeStage();
    const request: RenderViewRequest = {
      view: "rendered",
      content:
        template === "chat"
          ? { template, title: "Alerts", messages: [] }
          : { template, from: "Sample app", subject: "Recovered", html: "<p>Healthy</p>" },
    };
    await expect(stage.renderView(request)).rejects.toThrow("Unknown view");
    await stage.openView({ actor: "alice", view: request.view, type: "rendered", template });
    await expect(stage.renderView(request, AbortSignal.abort())).rejects.toThrow();
    expect(stage.renderRequests).toEqual([]);
    await expect(stage.renderView(request)).resolves.toEqual({
      view: request.view,
      rendered: true,
    });
    const pushed = structuredClone(request);
    if (request.content.template === "chat") request.content.title = "Changed";
    else if (request.content.template === "email") request.content.html = "Changed";
    expect(stage.renderRequests).toEqual([pushed]);
    const wrong: RenderViewRequest = {
      view: request.view,
      content:
        template === "chat"
          ? { template: "email", from: "Sample app", subject: "Wrong", html: "" }
          : { template: "chat", title: "Wrong", messages: [] },
    };
    await expect(stage.renderView(wrong)).rejects.toThrow("template");
    await stage.closeView({ view: request.view });
    await expect(stage.renderView(request)).rejects.toThrow("Unknown view");
    await stage.openView({
      actor: "alice",
      view: request.view,
      type: "page",
      url: "https://example.test",
    });
    await expect(stage.renderView(request)).rejects.toThrow("template");
    const events = [];
    for await (const event of stage.events(0)) events.push(event);
    expect(events.map((event) => event.kind)).toEqual([
      "view_opened",
      "view_closed",
      "view_opened",
    ]);
    expect(JSON.stringify(events)).not.toContain("Healthy");
  }
);
