import { ViewPlayer } from "@corvo/qa-replay/player";
import type { ReplayView } from "@corvo/qa-replay";
import { materializeResources } from "@corvo/qa-replay/resources";
import { inIsolatedSurface } from "@corvo/qa-replay/isolated-surface";
declare global {
  interface Window {
    frameNonce: string;
  }
}
const nonce = window.frameNonce;
const root = document.getElementById("replay")!;
let player: ViewPlayer | undefined;
let resources: ReturnType<typeof materializeResources>[] = [];
const release = () => {
  player?.destroy();
  player = undefined;
  for (const resource of resources) resource.destroy();
  resources = [];
};
const send = (kind: string) => parent.postMessage({ nonce, kind }, "*");
window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== parent || event.data?.nonce !== nonce) return;
  const data = event.data;
  try {
    if (data.kind === "load") {
      const previousCursor = player?.cursorBefore(data.t);
      release();
      const view = data.view as ReplayView;
      for (const [path, rows] of Object.entries(view.blocks)) {
        const resource = materializeResources(data.resources[path]);
        resources.push(resource);
        for (const row of rows) row.event = resource.rewrite(row.event);
      }
      player = new ViewPlayer(
        root,
        view,
        (width, height) => parent.postMessage({ nonce, kind: "viewport", width, height }, "*"),
        (point) => parent.postMessage({ nonce, kind: "cursor", point }, "*"),
        previousCursor
      );
      player.setSpeed(data.speed);
      inIsolatedSurface(() => player!.seek(data.t, data.playing));
      send("loaded");
    } else if (data.kind === "seek") inIsolatedSurface(() => player?.seek(data.t, data.playing));
    else if (data.kind === "advance") inIsolatedSurface(() => player?.advance(data.t));
    else if (data.kind === "speed") player?.setSpeed(data.speed);
    else if (data.kind === "destroy") release();
  } catch {
    send("error");
  }
});
send("ready");
