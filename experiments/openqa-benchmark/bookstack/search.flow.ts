import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "bookstack.search",
  name: "Compare search results with a book",
  story:
    "A reader searches everything and finds the same chapters and pages of a book when opening that book.",
  actors: { tester: { views: ["web"] } },
  views: { web: { surface: "web" } },
  run: async ({ tester, expect }) => {
    // --- Page reading helpers, identical in the six BookStack flows ---
    type Node = { depth: number; role: string; name: string; flags: string; value: string };
    const read = async (): Promise<Node[]> => {
      const result = await tester.tool("view_snapshot", {});
      if (!result.ok || result.data.truncated) throw new Error("Page snapshot is incomplete");
      return String(result.data.text)
        .split("\n")
        .map((line) => {
          const quoted = /^\s*- '((?:[^']|'')*)'(.*)$/.exec(line);
          const item = quoted
            ? quoted[1]!.replaceAll("''", "'") + quoted[2]!
            : line.trim().slice(2);
          const [head = "", role = "", name = '""', flags = ""] =
            /^([\w/]+)(?: ("(?:\\.|[^"\\])*"))?((?: \[[^\]]+\])*)/.exec(item) ?? [];
          const rest = item.slice(head.length).replace(/^:\s*/, "");
          const value = rest.startsWith('"') ? String(JSON.parse(rest)) : rest;
          return { depth: line.search(/\S/), role, name: String(JSON.parse(name)), flags, value };
        });
    };
    const under = (page: Node[], parent: Node | undefined): Node[] => {
      const start = parent ? page.indexOf(parent) + 1 : page.length;
      const end = page.findIndex((node, i) => i >= start && node.depth <= parent!.depth);
      return page.slice(start, end < 0 ? undefined : end);
    };
    const find = (page: Node[], role: string, name: string) =>
      page.find((node) => node.role === role && node.name.trim() === name);
    const titled = (page: Node[], title: string) =>
      page.some((n) => n.role === "heading" && n.flags.includes("[level=1]") && n.name === title);
    // Rereads the page for up to 10 seconds, then fails through an expect that names the check.
    const until = async (message: string, test: (page: Node[]) => boolean): Promise<Node[]> => {
      for (let attempt = 0; attempt < 20; attempt++) {
        const page = await read();
        if (test(page)) return page;
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      await expect.web.url({ matches: message });
      return [];
    };

    // Chapters and pages among the entity links, as sorted "chapter Title" or "page Title" entries.
    const contents = (page: Node[], belongs: (parts: Node[]) => boolean) =>
      page
        .flatMap((link) => {
          if (link.role !== "link") return [];
          const parts = under(page, link);
          const kind = /\/books\/[^/]+\/(chapter|page)\//.exec(parts[0]?.value ?? "")?.[1];
          const heading = parts.find((n) => n.role === "heading");
          return kind && heading && belongs(parts) ? [`${kind} ${heading.name}`] : [];
        })
        .sort();

    await tester.do(
      "[s1] Click the search icon button in the top bar. Leave the search box empty."
    );
    const results = await until(
      "s1: search results page with 'Update Search' appears",
      (p) => titled(p, "Search Results") && !!find(p, "button", "Update Search")
    );
    // Each result names the book it belongs to.
    const found = contents(results, (parts) => parts.some((n) => n.value === "Book2"));

    await tester.do("[s2] Click the 'Books' link in the top navigation.");
    await until("s2: books listing page is shown", (p) => titled(p, "Books"));

    await tester.do("[s3] Click the book whose title is exactly 'Book2' in the books list.");
    await until("s3: chapters and pages in 'Book2' equal those in the search results", (p) => {
      const inBook = contents(
        under(
          p,
          p.find((n) => n.role === "main")
        ),
        () => true
      );
      return (
        titled(p, "Book2") && found.length > 0 && JSON.stringify(inBook) === JSON.stringify(found)
      );
    });
  },
});
