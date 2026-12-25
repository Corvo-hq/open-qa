import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "bookstack.create_book",
  name: "Create a book",
  story:
    "An admin adds a new book and finds it in the books list next to the books that were there before.",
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

    // The books list as sorted "title | description" entries.
    const books = (page: Node[]) => {
      const main = under(
        page,
        page.find((n) => n.role === "main")
      );
      const cards = main.filter(
        (n) => n.role === "link" && under(main, n).some((c) => c.role === "heading")
      );
      const entries = cards.map((card) => {
        const parts = under(main, card);
        const title = parts.find((n) => n.role === "heading")?.name;
        return `${title} | ${parts.find((n) => n.role === "paragraph")?.value ?? ""}`;
      });
      return entries.sort();
    };

    await tester.do("[s1] Click the 'Books' link in the top navigation.");
    const before = books(await until("s1: books listing page appears", (p) => titled(p, "Books")));

    await tester.do("[s2] Click the 'Create New Book' link.");
    await until("s2: book form with a 'Save Book' button", (p) => !!find(p, "button", "Save Book"));

    await tester.do("[s3] Type 'New Book' in the Name field.");
    await until(
      "s3: Name field contains the typed text",
      (p) => find(p, "textbox", "Name")?.value === "New Book"
    );

    await tester.do("[s4] Type 'New Book Description' in the Description field.");
    await until("s4: Description field contains the typed text", (p) =>
      p.some((n) => n.value === "New Book Description")
    );

    await tester.do("[s5] Scroll the page down to the bottom.");
    await expect.web.visible({ text: "Cancel", within: "5s" });
    await expect.web.visible({ role: "button", name: "Save Book", within: "5s" });

    await tester.do("[s6] Click the 'Save Book' button.");
    await until("s6: page title is 'New Book'", (p) => titled(p, "New Book"));

    await tester.do("[s7] Click the 'Books' link in the top navigation.");
    const expected = JSON.stringify([...before, "New Book | New Book Description"].sort());
    await until(
      "s7: books list equals the earlier list plus the new book",
      (p) => titled(p, "Books") && JSON.stringify(books(p)) === expected
    );
  },
});
