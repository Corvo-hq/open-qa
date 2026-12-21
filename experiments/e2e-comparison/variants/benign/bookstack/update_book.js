// Benign (reposition): the collapsed "Default Page Template" section moves above "Cover Image" on the edit form.
benign(/^\/books\/[^/]+\/edit/, () => {
  const template = document.querySelector("form #template-control");
  const logo = document.querySelector("form #logo-control");
  if (!template || !logo || template.dataset.qaMoved) return;
  template.dataset.qaMoved = "1";
  logo.parentElement.insertBefore(template, logo);
});
