import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "bookstack.settings",
  name: "Browse the settings pages",
  story:
    "An admin opens the settings and moves through the customization, registration and sorting sections.",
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

    await tester.do("[s1] Click the 'Settings' link in the top navigation.");
    await until(
      "s1: page with 'Save Settings' button appears",
      (p) => !!find(p, "button", "Save Settings")
    );

    await tester.do("[s2] Click 'Customization' in the sidebar.");
    await until(
      "s2: page 'Customization' with 'Save Settings' button appears",
      (p) => titled(p, "Customization") && !!find(p, "button", "Save Settings")
    );

    await tester.do("[s3] Click 'Registration' in the sidebar.");
    await until(
      "s3: page 'Registration' with 'Save Settings' button appears",
      (p) => titled(p, "Registration") && !!find(p, "button", "Save Settings")
    );

    await tester.do("[s4] Click 'Sorting' in the sidebar.");
    await until(
      "s4: page 'Sorting' with 'Create Sort Rule' button appears",
      (p) => titled(p, "Sorting") && !!find(p, "link", "Create Sort Rule")
    );
  },
});
