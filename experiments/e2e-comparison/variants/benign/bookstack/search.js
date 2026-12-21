// Benign (dom-wrap): the "Update Search" button is wrapped in an extra span.
benign(/^\/search/, () => {
  const button = document.querySelector("#search-system form button[type=\"submit\"].button");
  if (!button || button.parentElement.classList.contains("qa-benign-wrap")) return;
  const wrap = document.createElement("span");
  wrap.className = "qa-benign-wrap";
  button.parentElement.insertBefore(wrap, button);
  wrap.appendChild(button);
});
