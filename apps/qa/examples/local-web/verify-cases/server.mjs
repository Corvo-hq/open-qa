import { createServer } from "node:http";
import { setTimeout } from "node:timers";

// Both deployments expose the same UI. Only the saved result and destination differ.
export async function startOrders(broken) {
  const server = createServer((request, response) => {
    if (request.url === "/save" && request.method === "POST") {
      setTimeout(() => {
        response.writeHead(broken ? 500 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify({ orders: broken ? [] : ["Pen", "Ink", "Paper"] }));
      }, 80);
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/saved") {
      response.end(
        `<!doctype html><title>Workshop</title><main><h1>Orders</h1><p role="status">${broken ? "Save failed" : "Saved 3 orders"}</p><ul>${broken ? "" : "<li>Pen</li><li>Ink</li><li>Paper</li>"}</ul></main>`
      );
      return;
    }
    if (request.url !== "/") {
      response.end("<title>Workshop</title><h1>Workshop details</h1>");
      return;
    }
    response.end(`<!doctype html><title>Workshop</title><main><h1>Orders</h1>
      <a href="${broken ? "/other" : "/details"}">Details</a><button>Save</button>
      <p role="status"></p><ul></ul></main><script>
      document.querySelector("button").onclick=async()=>{
        const result=await fetch("/save",{method:"POST"}); const data=await result.json();
        document.querySelector("[role=status]").textContent=result.ok?"Saved 3 orders":"Save failed";
        document.querySelector("ul").replaceChildren(...data.orders.map(name=>{
          const item=document.createElement("li");item.textContent=name;return item;
        })); document.body.dataset.settled="true";
      };</script>`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
