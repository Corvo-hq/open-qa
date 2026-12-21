// Benign (button reposition): swap the order of Cancel and Save Book on the book form.
(() => {
  const apply = () => {
    const save = Array.from(document.querySelectorAll("button")).find(
      (b) => b.textContent.trim() === "Save Book" && !b.dataset.benign
    );
    const cancel = save?.parentElement?.querySelector("a.button.outline, a.button");
    if (!save || !cancel || cancel === save) return;
    save.dataset.benign = "1";
    save.parentElement.insertBefore(save, cancel);
  };
  document.addEventListener("DOMContentLoaded", apply);
  new MutationObserver(apply).observe(document, { childList: true, subtree: true });
})();
