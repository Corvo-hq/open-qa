// Benign: the "Valid Until" label reads "Expiry Date" on the quote page (synonym, not in the requirement).
benign(/^\/quotes\/[^/]+\/edit/, () => renameText("dt, dt *", "Valid Until", "Expiry Date"));
