import { expect, it } from "vitest";
import { frameHtml, frameMessage } from "./replay-frame";
it("requires both an attached source and the unguessable channel", () => {
  const source = {} as Window,
    nonce = "ffb2b766-9a4f-4a8f-a395-e833f8c821e4";
  const event = { source, data: { nonce, kind: "loaded" } } as unknown as MessageEvent;
  expect(frameMessage(event, source, nonce)).toBe(true);
  expect(frameMessage(event, {} as Window, nonce)).toBe(false);
  expect(frameMessage(event, source, "wrong")).toBe(false);
  expect(frameMessage({ source: null, data: { nonce } } as MessageEvent, null, nonce)).toBe(false);
  const html = frameHtml("trusted();</script>", "</style>", nonce);
  expect(html).toContain("default-src 'none'");
  expect(html).toContain("connect-src 'none'");
  expect(html).toContain("form-action 'none'");
  expect(html).not.toContain("unsafe-eval");
  expect(html).toContain('<div id="replay" inert>');
  expect(html).toContain("pointer-events:none");
  expect(html).toContain("trusted();<\\/script>");
});
