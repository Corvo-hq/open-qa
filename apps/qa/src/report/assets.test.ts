import { expect, it } from "vitest";
import { MAX_SLOWDOWN, slowdown } from "../testing/slowdown";
import { embeddedAssets } from "./assets";

it("rewrites CSS with a 200 KB identifier in time linear in its length", async () => {
  const embedded = embeddedAssets({}, new Map());
  const selector = (n: number) => `.${"x".repeat(n)}{}`;
  const event = (n: number) => ({
    type: 2,
    timestamp: 1,
    data: { _cssText: `${selector(n)}.icon{background:url(https://uncached.test/image.png)}` },
  });
  const [whole, tenth] = [event(200_000), event(20_000)];
  expect(embedded.rewrite(whole).data).toEqual({
    _cssText: `${selector(200_000)}.icon{background:url("data:,")}`,
  });
  const ratio = await slowdown(
    () => embedded.rewrite(whole),
    () => {
      for (let i = 0; i < 10; i++) embedded.rewrite(tenth);
    }
  );
  expect(ratio).toBeLessThan(MAX_SLOWDOWN);
});

it("embeds FontFace and CSS property mutations without changing the input event", () => {
  const bytes = Buffer.from("cached-font-or-image");
  const embedded = embeddedAssets(
    {
      "https://example.test/font.woff2": { hash: "font", mime: "font/woff2", bytes: bytes.length },
      "https://example.test/image.avif": { hash: "image", mime: "image/avif", bytes: bytes.length },
    },
    new Map([
      ["font", bytes],
      ["image", bytes],
    ])
  );
  const font = {
    type: 3,
    timestamp: 1,
    data: { source: 10, fontSource: 'url("./font.woff2")', buffer: false },
  };
  expect(embedded.rewrite(font, "https://example.test/").data).toMatchObject({
    fontSource: 'url("open-qa-asset:0")',
  });
  expect(embedded.resources["open-qa-asset:0"]).toEqual({
    mime: "font/woff2",
    content: bytes.toString("base64"),
    css: false,
  });
  expect(font.data.fontSource).toBe('url("./font.woff2")');
  const style = {
    type: 3,
    timestamp: 2,
    data: {
      source: 13,
      id: 2,
      index: [0],
      set: { property: "background", value: 'url("./image.avif")' },
    },
  };
  expect(embedded.rewrite(style, "https://example.test/").data).toMatchObject({
    set: { value: 'url("open-qa-asset:1")' },
  });
  expect(
    embedded.rewrite({
      type: 3,
      timestamp: 3,
      data: { source: 8, rule: 'body{background:\\75rl("https://uncached.test/image.png")}' },
    }).data
  ).toMatchObject({
    rule: 'body{background:url("data:,")}',
  });
});

it("preserves escaped selectors and strings while embedding escaped CSS URLs", () => {
  const embedded = embeddedAssets(
    { "https://example.test/font.woff2": { hash: "font", mime: "font/woff2", bytes: 4 } },
    new Map([["font", Buffer.from("font")]])
  );
  const css = String.raw`.md\:hidden{display:none}.grid-cols-\[56px_1fr\]{grid-template-columns:56px 1fr}.quote:after{content:"\2192"}@font-face{font-family:Fixture;src:\75rl("./f\6f nt.woff2")}`;
  const event = embedded.rewrite(
    { type: 2, timestamp: 1, data: { _cssText: css } },
    "https://example.test/"
  );
  expect(event.data).toEqual({
    _cssText: String.raw`.md\:hidden{display:none}.grid-cols-\[56px_1fr\]{grid-template-columns:56px 1fr}.quote:after{content:"\2192"}@font-face{font-family:Fixture;src:url("open-qa-asset:0")}`,
  });
});

it("keeps literal URLs in CSS strings and comments while embedding resource tokens", () => {
  const embedded = embeddedAssets({}, new Map());
  const value = String.raw`/* url(https://example.test/comment.png) */ .label:after{content:'url("https://example.test/text.png")'} .icon{background:URL("https://uncached.test/image.png")}`;
  expect(
    embedded.rewrite({ type: 3, timestamp: 1, data: { source: 8, rule: value } }).data
  ).toMatchObject({
    rule: String.raw`/* url(https://example.test/comment.png) */ .label:after{content:'url("https://example.test/text.png")'} .icon{background:url("data:,")}`,
  });
});

it.each([
  [
    String.raw`.before\:content-\[\'\'\]::before{content:""}@font-face{src:url(x.woff2)}.b{content:'z'}`,
    String.raw`.before\:content-\[\'\'\]::before{content:""}@font-face{src:url("open-qa-asset:0")}.b{content:'z'}`,
  ],
  [
    String.raw`.a\[\'\'\]{color:red}.c{background:url(i.png)}.d{content:'q'}`,
    String.raw`.a\[\'\'\]{color:red}.c{background:url("open-qa-asset:0")}.d{content:'q'}`,
  ],
  [
    String.raw`.a\[\"\"\]{color:red}.c{background:\75rl(i.png)}.d{content:"q"}`,
    String.raw`.a\[\"\"\]{color:red}.c{background:url("open-qa-asset:0")}.d{content:"q"}`,
  ],
])("embeds resources after escaped selector quotes: %s", (input, expected) => {
  const embedded = embeddedAssets(
    {
      "https://example.test/x.woff2": { hash: "font", mime: "font/woff2", bytes: 4 },
      "https://example.test/i.png": { hash: "image", mime: "image/png", bytes: 5 },
    },
    new Map([
      ["font", Buffer.from("font")],
      ["image", Buffer.from("image")],
    ])
  );
  expect(
    embedded.rewrite({ type: 2, timestamp: 1, data: { _cssText: input } }, "https://example.test/")
      .data
  ).toEqual({ _cssText: expected });
});

it.each(["xmlns='x'", "data-label='x"])(
  "consumes an unquoted URL with quotes before an escaped URL: %s",
  (attribute) => {
    const embedded = embeddedAssets(
      { "https://example.test/i.png": { hash: "image", mime: "image/png", bytes: 5 } },
      new Map([["image", Buffer.from("image")]])
    );
    const css = String.raw`.a{background:url(data:image/svg+xml,<svg ${attribute}/>)}.b{background:image-set(\75rl(i.png) 1x)}.c{content:'q'}`;
    expect(
      embedded.rewrite({ type: 2, timestamp: 1, data: { _cssText: css } }, "https://example.test/")
        .data
    ).toEqual({
      _cssText:
        '.a{background:url("data:,")}.b{background:image-set(url("open-qa-asset:0") 1x)}.c{content:\'q\'}',
    });
  }
);

it("embeds escaped imports and strips uncached imports while preserving literal text", () => {
  const embedded = embeddedAssets(
    { "https://example.test/theme.css": { hash: "css", mime: "text/css", bytes: 13 } },
    new Map([["css", Buffer.from("a{color:blue}")]])
  );
  const css = String.raw`@\69mport "theme.css" screen;@\69mport 'https://evil.test/a.css';/* @import 'comment.css' */.a{content:"@import 'text.css'"}`;
  expect(
    embedded.rewrite({ type: 2, timestamp: 1, data: { _cssText: css } }, "https://example.test/")
      .data
  ).toEqual({
    _cssText: String.raw`@import url("open-qa-asset:0") screen;@import url("data:,");/* @import 'comment.css' */.a{content:"@import 'text.css'"}`,
  });
  expect(embedded.resources["open-qa-asset:0"]).toEqual({
    mime: "text/css",
    content: "a{color:blue}",
    css: true,
  });
});
