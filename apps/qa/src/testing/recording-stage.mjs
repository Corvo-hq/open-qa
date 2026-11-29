import process from "node:process";
import { Buffer } from "node:buffer";
import console from "node:console";
import { createServer } from "node:http";
import { mkdir, writeFile, appendFile, cp, stat } from "node:fs/promises";
import { join } from "node:path";

const config = JSON.parse(process.env.QA_STAGE_CONFIG);
delete process.env.QA_STAGE_CONFIG;
const recordings = join(config.dir, "recordings");
const recording = { format: "rrweb", recordings: [{ view: "web", index: "web.rrweb.json" }] };
const server = createServer(async (req, res) => {
  if (req.headers.authorization !== `Bearer ${config.conductorToken}`) {
    res.writeHead(403).end();
    return;
  }
  if (req.url.startsWith("/events")) {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(": connected\n\n");
    return;
  }
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    let response;
    switch (req.url) {
      case "/health":
        response = { status: "ready", t: 0 };
        break;
      case "/redactions":
        response = { ok: true };
        break;
      case "/views":
      case "/actor/step":
        response = body;
        break;
      case "/record/start":
        await mkdir(recordings);
        await writeFile(
          join(recordings, "web.rrweb.json"),
          '[{"type":2,"data":{"text":"recorded before cancellation"}}'
        );
        await writeFile(join(recordings, "web.png"), "recorded screenshot");
        response = recording;
        break;
      case "/record/stop":
        await appendFile(
          join(recordings, "web.rrweb.json"),
          ',{"type":5,"data":{"tag":"stopped"}}]'
        );
        response = recording;
        break;
      case "/artifacts/flush":
        await cp(recordings, body.destination.path, { recursive: true });
        response = {
          artifacts: await Promise.all(
            ["web.rrweb.json", "web.png"].map(async (path) => ({
              path,
              contentType: path.endsWith("json") ? "application/json" : "image/png",
              bytes: (await stat(join(body.destination.path, path))).size,
            }))
          ),
        };
        break;
      default:
        res.writeHead(404).end();
        return;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(response));
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(0, "127.0.0.1", () =>
  console.log(`QA stage listening on http://127.0.0.1:${server.address().port}`)
);
