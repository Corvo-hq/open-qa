import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "invoiceninja.stop_recurring_invoice",
  name: "Stop a recurring invoice",
  story:
    "An admin stops a recurring invoice and it disappears from the upcoming recurring invoices.",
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

    const target = (page: Node[]) => {
      const row = rows(page).find((r) => find(under(page, r), "link", "123456"));
      return under(page, row);
    };
    // The bulk 'Actions' button stands before the table; each row has its own one.
    const bulkActions = (page: Node[]) =>
      find(
        page.slice(
          0,
          page.findIndex((n) => n.role === "table")
        ),
        "button",
        "Actions"
      );
    const panels = /^(Recent|Upcoming|Past Due|Expired) .+$/m;

    await tester.do("[s1] Click 'Recurring Invoices' in the sidebar.");
    await until(
      "s1: a table of recurring invoices is shown",
      (p) => !!find(p, "heading", "Recurring Invoices") && rows(p).length > 0
    );

    await tester.do("[s2] Check the checkbox of recurring invoice number '123456' in the table.");
    await until(
      "s2: the checkbox is checked and the 'Actions' button is enabled",
      (p) =>
        target(p).some((n) => n.role === "checkbox" && n.flags.includes("[checked]")) &&
        bulkActions(p)?.flags.includes("[disabled]") === false
    );

    await tester.do("[s3] Click the 'Actions' dropdown button above the table.");
    await until("s3: a dropdown with a 'Stop' option is shown", (p) =>
      p.some((n) => n.name === "Stop" || n.value === "Stop")
    );

    await tester.do("[s4] Click 'Stop' in the dropdown.");
    await until("s4: the status of the invoice is 'Paused'", (p) =>
      target(p).some((n) => n.role === "cell" && n.name === "Paused")
    );

    await tester.do("[s5] Click 'Dashboard' in the sidebar.");
    // Give the panel time to load: while it is loading it has no rows either.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await until("s5: 'Upcoming Recurring Invoices' no longer contains invoices", (_, text) => {
      const panel = text.split("Upcoming Recurring Invoices\n")[1];
      return panel !== undefined && !/\S\t/.test(panel.split(panels)[0]!);
    });
  },
});
