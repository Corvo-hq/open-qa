import type { CDPSession, Frame, Page } from "playwright";

type Entries = { name: string; value: string }[];
type Remember = (entries: Entries) => void;

// A process target's frame tree includes its same-process children. Use storage
// keys (including the partition), rather than deriving an origin from a URL.
async function readTarget(session: Pick<CDPSession, "send">, remember: Remember) {
  const { frameTree } = await session.send("Page.getFrameTree");
  const pending = [frameTree];
  const covered = new Map<string, number>();
  const keys = new Set<string>();
  while (pending.length) {
    const { frame, childFrames } = pending.pop()!;
    pending.push(...(childFrames ?? []));
    try {
      const { storageKey } = await session.send("Storage.getStorageKeyForFrame", {
        frameId: frame.id,
      });
      if (!keys.has(storageKey)) {
        const { entries } = await session.send("DOMStorage.getDOMStorageItems", {
          storageId: { storageKey, isLocalStorage: true },
        });
        remember(entries.map(([name, value]) => ({ name: name!, value: value! })));
        keys.add(storageKey);
      }
      const url = frame.url + (frame.urlFragment ?? "");
      covered.set(url, (covered.get(url) ?? 0) + 1);
    } catch {
      // Opaque documents and older Chromium targets require the frame fallback.
    }
  }
  return covered;
}

async function readFrame(frame: Frame) {
  return frame.evaluate(() => {
    try {
      const storage = window.localStorage;
      const entries: { name: string; value: string }[] = [];
      for (let i = 0; i < storage.length; i++) {
        const name = Storage.prototype.key.call(storage, i);
        if (name !== null)
          entries.push({ name, value: Storage.prototype.getItem.call(storage, name)! });
      }
      if (!(storage instanceof Storage)) throw new Error("Storage unavailable");
      return entries;
    } catch (error) {
      if (error instanceof DOMException && error.name === "SecurityError") return [];
      throw error;
    }
  });
}

export async function readFrameStorage(
  page: Page,
  session: Pick<CDPSession, "send">,
  remember: Remember,
  signal?: AbortSignal
) {
  const covered = await readTarget(session, remember).catch(() => new Map<string, number>());
  signal?.throwIfAborted();
  const frames = page.frames();
  const counts = new Map<string, number>();
  for (const frame of frames) counts.set(frame.url(), (counts.get(frame.url()) ?? 0) + 1);
  const reads = await Promise.allSettled(
    frames.map(async (frame) => {
      const url = frame.url();
      if (covered.get(url) === counts.get(url)) return;
      // Out-of-process frames can have their own CDP target.
      if (frame !== page.mainFrame()) {
        const child = await page
          .context()
          .newCDPSession(frame)
          .catch(() => undefined);
        if (child) {
          let closing: Promise<void> | undefined;
          const detach = () => (closing ??= child.detach().catch(() => {}));
          signal?.addEventListener("abort", detach, { once: true });
          try {
            signal?.throwIfAborted();
            if ((await readTarget(child, remember)).has(url)) return;
          } catch {
            // The target may have moved during navigation.
          } finally {
            signal?.removeEventListener("abort", detach);
            await detach();
          }
        }
      }
      signal?.throwIfAborted();
      remember(await readFrame(frame));
    })
  );
  if (reads.some((r) => r.status === "rejected")) throw new Error("Frame storage unavailable");
}
