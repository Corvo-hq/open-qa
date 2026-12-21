// Benign: the "PO #" field label reads "Purchase Order #" on the new-invoice form (synonym, not in the requirement).
benign(/^\/invoices\/create/, () => renameText("dt, dt *", "PO #", "Purchase Order #"));
