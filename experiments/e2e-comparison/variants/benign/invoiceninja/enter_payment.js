// Benign: the "Transaction Reference" label reads "Reference Number" (synonym, not in the requirement).
benign(/^\/payments\//, () => renameText("dt, dt *", "Transaction Reference", "Reference Number"));
