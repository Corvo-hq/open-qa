import { defineFlow } from "@corvo/qa-engine";

// The requirement step of any program step is the latest "[sN]" label before it.
export default defineFlow({
  key: "invoiceninja.view_invoice_details",
  name: "View invoice details",
  story: "An admin opens an invoice and the listed products add up to its subtotal.",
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

    const amount = (value: string) => Math.round(Number(value.replace(/[^\d.-]/g, "")) * 100);
    const subtotal = (text: string) => amount(/Subtotal\s+(\S.*)/i.exec(text)?.[1] ?? "NaN");
    // The line items with the values of the named columns; amounts are in cents.
    const items = (page: Node[]) => {
      const headers = page.filter((n) => n.role === "columnheader").map((n) => n.name);
      return rows(page).flatMap((row) => {
        const parts = under(page, row);
        const cells = parts.filter((n) => n.role === "cell");
        if (cells.length < headers.length) return [];
        const input = (column: string) =>
          under(parts, cells[headers.indexOf(column)]).find((n) => n.role === "textbox")?.value ??
          "";
        return [{ cost: amount(input("Unit Cost")), quantity: Number(input("Quantity")) }];
      });
    };
    // Every line total on the page, including those past the end of the snapshot.
    const totals = (text: string) =>
      (/Line Total([^]*)Add Item/i.exec(text)?.[1]?.match(/\$ ?[\d,.]+/g) ?? []).map(amount);

    await tester.do("[s1] Click 'Invoices' in the sidebar.");
    await until(
      "s1: a table of invoices is shown",
      (p) => !!find(p, "heading", "Invoices") && rows(p).length > 0
    );

    await tester.do("[s2] Click the invoice number '123456' in the table.");
    await until(
      "s2: the invoiced products calculation is consistent with the subtotal",
      (p, text) => {
        const lines = items(p);
        const sums = totals(text);
        return (
          lines.length > 0 &&
          lines.every((line, i) => Math.round(line.cost * line.quantity) === sums[i]) &&
          sums.reduce((sum, total) => sum + total, 0) === subtotal(text)
        );
      }
    );
  },
});
