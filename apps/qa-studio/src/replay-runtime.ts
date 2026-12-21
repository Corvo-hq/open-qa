import { ViewPlayer } from "@corvo/qa-replay/player";
import type { OverlayFrame, OverlayOptions, ReplayView } from "@corvo/qa-replay";
import { materializeResources, type ReportAssets } from "@corvo/qa-replay/resources";
import { inIsolatedSurface } from "@corvo/qa-replay/isolated-surface";
declare global {
  interface Window {
    frameNonce: string;
  }
}
const nonce = window.frameNonce;
const root = document.getElementById("replay")!;
const send = (kind: string, fields = {}) => parent.postMessage({ nonce, kind, ...fields }, "*");

type Recording = {
  view: ReplayView;
  resources: ReturnType<typeof materializeResources>[];
};
type Position = { t: number; playing: boolean };
type Presentation = {
  host: HTMLDivElement;
  player: ViewPlayer;
  recording: Recording;
  checkpoint: number;
  viewport?: ReplayView["viewport"];
  overlay?: OverlayFrame;
  wait: AbortController;
};
let recording: Recording | undefined;
let active: Presentation | undefined;
let pending: Presentation | undefined;
let speed = 1;
let options: Partial<OverlayOptions> = {};

function dispose(frame: Presentation | undefined) {
  if (!frame) return;
  frame.wait.abort();
  frame.player.destroy();
  frame.host.remove();
  if (frame.recording !== recording && frame.recording !== active?.recording) {
    for (const resource of frame.recording.resources) resource.destroy();
  }
}

function replaceRecording(view: ReplayView, assets: Record<string, ReportAssets>) {
  if (recording && recording !== active?.recording && recording !== pending?.recording)
    for (const resource of recording.resources) resource.destroy();
  const next: Recording = { view, resources: [] };
  for (const [path, rows] of Object.entries(view.blocks)) {
    const resource = materializeResources(assets[path]);
    next.resources.push(resource);
    for (const row of rows) row.event = resource.rewrite(row.event);
  }
  recording = next;
}

// Stylesheet resources are embedded. Keep the old image visible while the new DOM
// and its styles load, with a deadline for incomplete or damaged recordings.
function readyToPaint(frame: Presentation) {
  return new Promise<void>((resolve) => {
    const signal = frame.wait.signal;
    if (signal.aborted) return resolve();
    const surface = frame.host.querySelector("[data-rrweb-surface]");
    const links = Array.from(
      surface?.shadowRoot?.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]') ?? []
    ).filter((link) => !link.sheet);
    let remaining = links.length;
    const complete = () => {
      clearTimeout(deadline);
      resolve();
    };
    const deadline = setTimeout(complete, 400);
    signal.addEventListener("abort", complete, { once: true });
    const loaded = () => {
      if (--remaining === 0) complete();
    };
    for (const link of links) {
      link.addEventListener("load", loaded, { once: true, signal });
      link.addEventListener("error", loaded, { once: true, signal });
    }
    if (!remaining) requestAnimationFrame(complete);
  });
}

function present({ t, playing }: Position) {
  if (!recording) return;
  dispose(pending);
  pending = undefined;
  const host = document.createElement("div");
  host.dataset.staging = "";
  root.append(host);
  const player = new ViewPlayer(
    host,
    recording.view,
    (width, height) => {
      frame.viewport = { width, height };
      if (frame === active) send("viewport", frame.viewport);
    },
    (overlay) => {
      frame.overlay = overlay;
      if (frame === active) send("overlay", { frame: overlay });
    },
    active?.player.cursorBefore(t),
    options
  );
  const frame: Presentation = {
    host,
    player,
    recording,
    checkpoint: player.checkpointAt(t),
    wait: new AbortController(),
  };
  pending = frame;
  player.setSpeed(speed);
  inIsolatedSurface(() => player.seek(t, playing));
  void readyToPaint(frame).then(() => {
    if (frame !== pending) return;
    pending = undefined;
    const previous = active;
    active = frame;
    delete host.dataset.staging;
    if (frame.viewport) send("viewport", frame.viewport);
    dispose(previous);
    // Stylesheets are in place now: target boxes and the paused frame can be measured again.
    player.refresh();
    if (frame.overlay) send("overlay", { frame: frame.overlay });
    send("loaded");
  });
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.source !== parent || event.data?.nonce !== nonce) return;
  const data = event.data;
  try {
    if (data.kind === "load") {
      speed = data.speed;
      options = {
        effects: data.options?.effects !== false,
        camera: data.options?.camera !== false,
      };
      replaceRecording(data.view, data.resources);
      present(data);
    } else if (data.kind === "seek") {
      present(data);
    } else if (data.kind === "advance") {
      const target = pending ?? active;
      if (!target) return;
      if (target.player.checkpointAt(data.t) !== target.checkpoint) {
        present({ t: data.t, playing: true });
      } else if (target.checkpoint !== -1) {
        inIsolatedSurface(() => target.player.advance(data.t));
      }
    } else if (data.kind === "speed") {
      speed = data.speed;
      active?.player.setSpeed(speed);
      pending?.player.setSpeed(speed);
    } else if (data.kind === "options") {
      options = {
        effects: data.options?.effects !== false,
        camera: data.options?.camera !== false,
      };
      active?.player.setOptions(options);
      pending?.player.setOptions(options);
    } else if (data.kind === "destroy") {
      recording = undefined;
      dispose(pending);
      const previous = active;
      active = undefined;
      pending = undefined;
      dispose(previous);
    }
  } catch {
    send("error");
  }
});
send("ready");
