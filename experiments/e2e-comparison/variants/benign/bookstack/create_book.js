// Benign (reposition): Save Book is placed before Cancel on the book form.
benign(/^\/(create-book|books\/create)/, () => {
  const save = [...document.querySelectorAll("button")].find((b) => b.textContent.trim() === "Save Book");
  const cancel = save?.parentElement?.querySelector("a.button");
  if (!save || !cancel || save.dataset.qaMoved) return;
  save.dataset.qaMoved = "1";
  save.parentElement.insertBefore(save, cancel);
});
