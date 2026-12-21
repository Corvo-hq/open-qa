// Benign: the "Frequency" column header reads "Interval" (synonym, not in the requirement).
benign(/^\/recurring_invoices/, () => renameText("th, th *", "Frequency", "Interval"));
