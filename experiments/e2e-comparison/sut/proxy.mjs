#!/usr/bin/env node
// Reverse proxy that injects the current variant's script into every HTML page.
// Every tool talks to the SUT through this proxy, so all of them see the same
// original, mutant or benign version without needing their own init-script hook.
//
//   node sut/proxy.mjs --listen 8080 --upstream http://127.0.0.1:18080 --state results/.variant.json
//
// The state file is read on every HTML response: {"variant":"original"} or
// {"variant":"mutant","script":"<abs path to built script>"}. Writing it switches versions.
import http from "node:http";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    listen: { type: "string", default: "8080" },
    upstream: { type: "string", default: "http://127.0.0.1:18080" },
    state: { type: "string" },
  },
});
if (!values.state) throw new Error("--state is required");
const upstream = new URL(values.upstream);

function currentScript() {
  let state;
  try {
    state = JSON.parse(readFileSync(values.state, "utf8"));
  } catch {
    return "";
  }
  if (!state.script) return "";
  return readFileSync(state.script, "utf8");
}

function inject(html, script) {
  if (!script) return html;
  const tag = `<script data-e2e-variant>${script.replaceAll("</script", "<\\/script")}</script>`;
  const head = html.match(/<head[^>]*>/i);
  if (head) return html.replace(head[0], head[0] + tag);
  return tag + html;
}

http
  .createServer((req, res) => {
    const headers = { ...req.headers };
    delete headers["accept-encoding"]; // identity bodies so HTML can be rewritten
    const proxied = http.request(
      {
        hostname: upstream.hostname,
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers,
      },
      (up) => {
        const type = String(up.headers["content-type"] ?? "");
        if (!type.includes("text/html")) {
          res.writeHead(up.statusCode ?? 502, up.headers);
          up.pipe(res);
          return;
        }
        const chunks = [];
        up.on("data", (chunk) => chunks.push(chunk));
        up.on("end", () => {
          const body = Buffer.from(inject(Buffer.concat(chunks).toString("utf8"), currentScript()));
          const out = { ...up.headers, "content-length": String(body.length) };
          delete out["transfer-encoding"];
          delete out["content-security-policy"]; // inline variant script must run
          res.writeHead(up.statusCode ?? 502, out);
          res.end(body);
        });
      }
    );
    proxied.on("error", (error) => {
      res.writeHead(502, { "content-type": "text/plain" });
      res.end(`proxy error: ${error.message}`);
    });
    req.pipe(proxied);
  })
  .listen(Number(values.listen), "127.0.0.1", () =>
    console.log(`variant proxy :${values.listen} -> ${upstream.origin}`)
  );
