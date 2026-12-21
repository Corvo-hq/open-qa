// Benign: the "Invoice Date" label reads "Issue Date" on the invoice page (synonym, not in the requirement).
benign(/^\/invoices\/[^/]+\/edit/, () => renameText("dt, dt *", "Invoice Date", "Issue Date"));
