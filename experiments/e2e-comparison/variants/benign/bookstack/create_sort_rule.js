// Benign (dom-wrap): the settings sidebar nav is wrapped in an extra div.
benign(/^\/settings/, () => {
  const nav = document.querySelector("nav.active-link-list.in-sidebar");
  if (!nav || nav.parentElement.classList.contains("qa-benign-wrap")) return;
  const wrap = document.createElement("div");
  wrap.className = "qa-benign-wrap";
  nav.parentElement.insertBefore(wrap, nav);
  wrap.appendChild(nav);
});
