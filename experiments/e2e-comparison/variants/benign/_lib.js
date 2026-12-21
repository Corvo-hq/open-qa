// Shared helpers for benign variants. Each change is re-applied on every DOM mutation, does
// nothing when its target is missing, and never moves nodes a framework (React) owns.
const benign = (pathPattern, apply) => {
  const run = () => {
    if (!pathPattern.test(location.pathname)) return;
    try {
      apply();
    } catch {}
  };
  new MutationObserver(run).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  document.addEventListener("DOMContentLoaded", run);
  run();
};
// Replace the text of a text node whose trimmed value is exactly `from`, inside `selector`.
const renameText = (selector, from, to) => {
  for (const el of document.querySelectorAll(selector))
    for (const node of el.childNodes)
      if (node.nodeType === 3 && node.nodeValue.trim() === from) node.nodeValue = node.nodeValue.replace(from, to);
};
