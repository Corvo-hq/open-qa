// Benign (reposition): the "Copy" action moves to just after "Permissions" on the book page.
benign(/^\/books\/[^/]+\/?$/, () => {
  const copy = document.querySelector(".actions .icon-list > a[data-shortcut=\"copy\"]");
  const perms = document.querySelector(".actions .icon-list > a[data-shortcut=\"permissions\"]");
  if (!copy || !perms || copy.dataset.qaMoved) return;
  copy.dataset.qaMoved = "1";
  perms.after(copy);
});
