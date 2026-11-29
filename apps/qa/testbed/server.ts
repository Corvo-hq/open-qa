import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";

const files = new Set([
  "index.html",
  "clock.html",
  "moving.html",
  "canvas.html",
  "loading.html",
  "errors.html",
  "shared.html",
  "dialogs.html",
  "form.html",
  "popup.html",
  "app.js",
  "style.css",
]);

export async function startTestbed(port = 0) {
  let itemExists = true;
  let signInLabel = "Sign in";
  const hits: { method: string; path: string; host: string }[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      response.setHeader("cache-control", "no-store");
      if (path === "/api/hits" && request.method === "GET") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify(hits));
        return;
      }
      hits.push({ method: request.method ?? "GET", path, host: request.headers.host ?? "" });
      if (path === "/redirect-out" && request.method === "GET") {
        response
          .writeHead(302, {
            location: `http://localhost:${(server.address() as AddressInfo).port}/outside-redirect`,
          })
          .end();
        return;
      }
      if (path === "/api/session" && request.method === "GET") {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            authenticated:
              request.headers.cookie?.split("; ").includes("session=fixture-cookie") ?? false,
          })
        );
        return;
      }
      if (path === "/api/item" && ["GET", "DELETE"].includes(request.method ?? "")) {
        if (request.method === "DELETE") itemExists = false;
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ exists: itemExists }));
        return;
      }
      if (request.method !== "GET" && request.method !== "HEAD") {
        response.writeHead(405).end("Method not allowed");
        return;
      }
      if (path === "/download.txt") {
        response.writeHead(200, {
          "content-type": "text/plain",
          "content-disposition": 'attachment; filename="testbed.txt"',
        });
        response.end("Testbed download\n");
        return;
      }
      const file = path === "/" ? "index.html" : path.slice(1);
      if (!files.has(file)) {
        response.writeHead(404).end("Not found");
        return;
      }
      const source = await readFile(new URL(file, import.meta.url));
      const content =
        file === "form.html"
          ? Buffer.from(
              source
                .toString()
                .replace("<button>Sign in</button>", `<button>${signInLabel}</button>`)
            )
          : source;
      response.setHeader(
        "content-type",
        file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html; charset=utf-8"
      );
      response.end(request.method === "HEAD" ? undefined : content);
    })().catch(() => {
      response.writeHead(500).end("Testbed request failed");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return {
    renameSignIn: (label: "Sign in" | "Log in") => {
      signInLabel = label;
    },
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      }),
  };
}
