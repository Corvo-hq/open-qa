import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";

const esc = (value: string | number) =>
  String(value).replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character]!;
  });

export async function startApp() {
  const data = JSON.parse(await readFile(new URL("./data.json", import.meta.url), "utf8"));
  const account = data.accounts[0];
  const event = data.events[0];
  const server = createServer((request, response) => {
    if (request.url === "/workshop-help") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(
        '<main><h1>Workshop help</h1><button onclick="console.error(&quot;Schedule unavailable&quot;)">Show schedule</button><a href="/missing-guide">Read the guide</a></main>'
      );
      return;
    }
    if (request.url === "/missing-guide") {
      response.writeHead(404, { "content-type": "text/html; charset=utf-8" });
      response.end("<h1>Guide not found</h1>");
      return;
    }
    const confirmed = new URL(request.url ?? "/", "http://localhost").pathname === "/confirmed";
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    });
    response.end(
      `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Synthetic workshop</title><style>body{font:20px system-ui;max-width:720px;margin:10vh auto;padding:24px;background:#edf4f0;color:#153b31}main{padding:32px;background:white;border-radius:20px}label{display:block;margin:20px 0}input,button{font:inherit;padding:12px}button{background:#153b31;color:white;border:0;border-radius:8px}</style><main><p>open-qa · synthetic local example</p><h1>${esc(event.title)}</h1><p>${esc(event.seats)} practice seats · event ${esc(event.id)}</p><p>Visitor: ${esc(account.name)} (${esc(account.email)})</p><label>Practice password <input type="password" value="synthetic-password-only"></label>${confirmed ? '<h2 role="status">Reservation confirmed</h2>' : '<form action="/confirmed"><button>Reserve a seat</button></form>'}<p>All people and events on this page are invented.</p></main></html>`
    );
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      ),
  };
}
