import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "invoiceninja.view_products",
  name: "View products",
  story: "An admin opens the products list and gets the first ten products with pagination.",
  actors: { tester: { views: ["web"] } },
  views: { web: { surface: "web" } },
  run: async ({ tester, expect }) => {
    // --- Page reading helpers, identical in the six Invoice Ninja flows ---
    type Node = { depth: number; role: string; name: string; flags: string; value: string };
    const parse = (line: string): Node => {
      const quoted = /^\s*- '((?:[^']|'')*)'(.*)$/.exec(line);
      const item = quoted ? quoted[1]!.replaceAll("''", "'") + quoted[2]! : line.trim().slice(2);
      const [head = "", role = "", name = '""', flags = ""] =
        /^([\w/]+)(?: ("(?:\\.|[^"\\])*"))?((?: \[[^\]]+\])*)/.exec(item) ?? [];
      const rest = item.slice(head.length).replace(/^:\s*/, "");
      const value = rest.startsWith('"') ? String(JSON.parse(rest)) : rest;
      return { depth: line.search(/\S/), role, name: String(JSON.parse(name)), flags, value };
    };
    // Snapshots stop at 16,000 characters and long pages here exceed that, so a check on the end
    // of a page, or on something being absent, uses the page text instead.
    const read = async () => {
      const snapshot = await tester.tool("view_snapshot", {});
      const body = await tester.tool("view_text", {});
      if (!snapshot.ok || !body.ok || body.data.truncated) throw new Error("Page is unreadable");
      const lines = String(snapshot.data.text).split("\n");
      const page = (snapshot.data.truncated ? lines.slice(0, -1) : lines).map(parse);
      return { page, text: String(body.data.text) };
    };
    const under = (page: Node[], parent: Node | undefined): Node[] => {
      const start = parent ? page.indexOf(parent) + 1 : page.length;
      const end = page.findIndex((node, i) => i >= start && node.depth <= parent!.depth);
      return page.slice(start, end < 0 ? undefined : end);
    };
    const find = (page: Node[], role: string, name: string) =>
      page.find((node) => node.role === role && node.name.trim() === name);
    const rows = (page: Node[]) =>
      page.filter((n) => n.role === "row" && under(page, n).some((c) => c.role === "cell"));
    // Rereads the page for up to 10 seconds, then fails through an expect that names the check.
    const until = async (message: string, test: (page: Node[], text: string) => boolean) => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const { page, text } = await read();
        if (test(page, text)) return;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await expect.web.url({ matches: message });
    };

    await tester.do("[s1] Click 'Products' in the sidebar.");
    await until(
      "s1: a table of products with 10 rows and pagination at the bottom",
      (p, text) =>
        !!find(p, "heading", "Products") && rows(p).length === 10 && /Page \d+ of \d+/.test(text)
    );
  },
});
