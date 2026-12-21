// Benign: the "Notes" column header reads "Description" on Products (synonym, not in the requirement).
benign(/^\/products/, () => renameText("th, th *", "Notes", "Description"));
