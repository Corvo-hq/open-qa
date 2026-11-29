const find = (id) => document.getElementById(id);
const scenario = document.body.dataset.scenario;
if (scenario === "moving") {
  let clicks = 0;
  find("move").onclick = () => find("moving").classList.toggle("moved");
  find("moving").onclick = () => {
    find("result").textContent = `Target clicks: ${++clicks}`;
  };
}
if (scenario === "canvas") {
  const canvas = find("canvas");
  const context = canvas.getContext("2d");
  const draw = (clicked) => {
    context.clearRect(0, 0, 700, 400);
    context.fillStyle = clicked ? "#087f5b" : "#2055bb";
    context.fillRect(40, 40, 180, 60);
    context.fillStyle = "white";
    context.font = "22px system-ui";
    context.fillText(clicked ? "Clicked" : "Canvas button", 50, 78);
    [100, 180, 240].forEach((height, index) => {
      context.fillStyle = "#5284d8";
      context.fillRect(300 + index * 100, 350 - height, 60, height);
    });
  };
  draw(false);
  canvas.onclick = (event) => {
    if (
      event.offsetX >= 40 &&
      event.offsetX <= 220 &&
      event.offsetY >= 40 &&
      event.offsetY <= 100
    ) {
      draw(true);
      find("result").textContent = "Canvas button clicked";
    }
  };
}
if (scenario === "loading") {
  find("load").onclick = () => {
    find("delayed").textContent = "Loading";
    setTimeout(
      () => {
        find("delayed").textContent = "Delayed content ready";
      },
      Math.min(
        30_000,
        Math.max(300, Number(new URLSearchParams(location.search).get("delayMs")) || 300)
      )
    );
  };
  let batch = 1;
  const observer = new IntersectionObserver(([entry]) => {
    if (!entry.isIntersecting || batch >= 3) return;
    const section = document.createElement("section");
    section.className = "batch";
    section.textContent = `Batch ${++batch} ready`;
    find("batches").append(section);
    if (batch === 3) {
      find("more").textContent = "All batches loaded";
      observer.disconnect();
    }
  });
  observer.observe(find("more"));
}
if (scenario === "errors") {
  find("broken").onerror = () => {
    find("image-status").textContent = "Image failed";
  };
  find("broken").src = "/missing-image.png";
  find("error").onclick = () => {
    console.error("Intentional testbed console error");
    find("result").textContent = "Console error emitted";
  };
}
if (scenario === "shared") {
  const refresh = async (method = "GET") => {
    try {
      const response = await fetch("/api/item", { method });
      if (!response.ok) throw new Error("Item request failed");
      const item = await response.json();
      find("result").textContent = item.exists ? "Item exists" : "Item deleted";
    } catch {
      find("result").textContent = "Item request blocked";
    }
  };
  find("refresh").onclick = () => {
    void refresh();
  };
  find("delete").onclick = () => {
    void refresh("DELETE");
  };
  void refresh();
}
if (scenario === "form") {
  if (localStorage.getItem("auth") === "fixture-storage") {
    fetch("/api/session")
      .then((response) => response.json())
      .then((session) => {
        find("session").textContent = session.authenticated ? "Stored session ready" : "Signed out";
      });
  }
  find("form").onsubmit = (event) => {
    event.preventDefault();
    find("result").textContent = `Signed in as ${find("name").value} (${find("color").value})`;
  };
}
if (scenario === "dialogs") {
  find("permission").onclick = async () => {
    const result = "Notification" in window ? await Notification.requestPermission() : "denied";
    find("result").textContent =
      result === "granted" ? "Permission granted" : "Permission requires desktop support";
  };
}
if (scenario === "popup") {
  for (const [id, path, outside] of [
    ["local-popup", "/popup-local", false],
    ["outside-popup", "/popup-outside", true],
  ]) {
    find(id).onclick = () => {
      const url = new window.URL(path, window.location.href);
      if (outside) url.hostname = "localhost";
      const popup = window.open(url.href);
      // Observe actual closure rather than assuming view_list includes unmanaged pages.
      const check = window.setInterval(() => {
        if (!popup || popup.closed) {
          window.clearInterval(check);
          find("result").textContent = `${outside ? "Outside-origin" : "Same-origin"} popup closed`;
        }
      }, 20);
    };
  }
}
