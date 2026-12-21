// Benign (id-class): the settings sidebar nav and its links get extra classes; ids and active state untouched.
benign(/^\/settings/, () => {
  const nav = document.querySelector("nav.active-link-list.in-sidebar");
  if (!nav || nav.classList.contains("qa-benign-nav")) return;
  nav.classList.add("qa-benign-nav");
  for (const a of nav.querySelectorAll(":scope > a")) a.classList.add("qa-benign-link");
});
