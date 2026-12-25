import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "bookstack.create_sort_rule",
  name: "Create a sort rule",
  story: "An admin defines a new sort rule in the settings and finds it in the list of sort rules.",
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

    // The sort rules list as sorted "name | operations" entries.
    const rules = (page: Node[]) => {
      const links = page.filter(
        (n) =>
          n.role === "link" && under(page, n).some((c) => /\/sorting\/rules\/\d+$/.test(c.value))
      );
      const entries = links.map((link) => {
        const operations = page
          .slice(page.indexOf(link))
          .find((n) => n.role === "generic" && n.value);
        return `${link.name} | ${operations?.value}`;
      });
      return entries.sort();
    };
    const operation = "Name - Alphabetical (Asc)";
    const lists = (page: Node[], list: string) =>
      under(page, find(page, "list", list)).some((n) => n.value === operation);

    // The sidebar marks its active item by style only, which no expect or snapshot exposes.
    // s1 and s2 check that the page of the item that should be active is the one shown.
    await tester.do("[s1] Click the 'Settings' link in the top navigation.");
    await until(
      "s1: 'Features & Security' settings are shown",
      (p) => titled(p, "Features & Security") && !!find(p, "link", "Features & Security")
    );

    await tester.do("[s2] Click 'Sorting' in the sidebar.");
    const before = rules(
      await until(
        "s2: page 'Sorting' with 'Create Sort Rule' appears",
        (p) =>
          titled(p, "Sorting") &&
          !!find(p, "link", "Sorting") &&
          !!find(p, "link", "Create Sort Rule")
      )
    );

    await tester.do("[s3] Click the 'Create Sort Rule' button.");
    await until("s3: page with title 'Create Sort Rule' is shown", (p) =>
      titled(p, "Create Sort Rule")
    );

    await tester.do("[s4] Type 'New Sort Rule' in the sort rule Name field.");
    await until(
      "s4: Name field contains the typed text",
      (p) => find(p, "textbox", "Name")?.value === "New Sort Rule"
    );

    await tester.do("[s5] Scroll the page down to the bottom.");
    await expect.web.visible({ role: "button", name: "Save", within: "5s" });

    await tester.do(
      "[s6] Click the plus button of the available operation 'Name - Alphabetical (Asc)'."
    );
    await until(
      "s6: operation moved to the 'Configured Operations' list",
      (p) => lists(p, "Configured Operations") && !lists(p, "Available Operations")
    );

    await tester.do("[s7] Click the 'Save' button.");
    const expected = JSON.stringify([...before, `New Sort Rule | ${operation}`].sort());
    await until(
      "s7: sort rules list equals the earlier list plus the new rule",
      (p) => titled(p, "Sorting") && JSON.stringify(rules(p)) === expected
    );
  },
});
