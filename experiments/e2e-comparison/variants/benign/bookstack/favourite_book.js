// Benign (synonym): the Favourite action reads "Add to favourites", Unfavourite reads "Remove from favourites".
(() => {
  const labels = { Favourite: "Add to favourites", Unfavourite: "Remove from favourites" };
  const apply = () => {
    for (const button of document.querySelectorAll("button")) {
      for (const node of button.childNodes) {
        if (node.nodeType === Node.TEXT_NODE && labels[node.textContent.trim()])
          node.textContent = node.textContent.replace(node.textContent.trim(), labels[node.textContent.trim()]);
      }
      for (const span of button.querySelectorAll("span")) {
        const text = span.textContent.trim();
        if (labels[text] && span.children.length === 0) span.textContent = labels[text];
      }
    }
  };
  document.addEventListener("DOMContentLoaded", apply);
  new MutationObserver(apply).observe(document, { childList: true, subtree: true });
})();
