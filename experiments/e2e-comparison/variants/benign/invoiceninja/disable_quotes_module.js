// Benign: the "Overview" tab reads "Summary" on Account Management (synonym, not in the requirement).
benign(/^\/settings\/account_management/, () => renameText("main a, main a *, main button, main button *", "Overview", "Summary"));
