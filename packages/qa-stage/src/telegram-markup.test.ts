import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { telegramMessageSchema } from "./telegram-api";
import { messageHtml, messagePlain } from "./telegram-markup";
const synthetic = (name: string) =>
  telegramMessageSchema.parse(
    JSON.parse(readFileSync(new URL(`./fixtures/telegram/${name}.json`, import.meta.url), "utf8"))
  );
it("renders synthetic UTF-16 card entities without shifting text around a surrogate pair", () => {
  const card = synthetic("alert-intro");
  const html = messageHtml(card);
  expect(html).toContain("𝑊 <b>Workshop ready</b>");
  expect(html).toContain("<blockquote><b>Workshop</b>: paper boats");
  expect(html).toContain("<b>Items</b>: 3<br></blockquote>");
  expect(messagePlain(card)).toContain("practice-01");
  expect(card.reply_markup?.inline_keyboard[0]?.map((b) => b.text)).toEqual([
    "View instructions",
    "Open workshop",
  ]);
  expect(messageHtml(synthetic("alert-finalize"))).toContain("<b>");
});
it("renders the synthetic rich_message nested inline nodes, list and code block", () => {
  const rich = synthetic("chat-reply");
  const html = messageHtml(rich);
  expect(html).toContain("<b>Next step</b>: <code>foldPaper</code>");
  expect(html).toContain("<ul><li>•<p>Prepare 3 sheets of paper</p></li>");
  expect(html).toContain("<pre>const boat = foldPaper(&quot;blue&quot;);</pre>");
  expect(messagePlain(rich)).toContain("Next step: foldPaper");
  expect(html).not.toContain("unrendered");
});
