export interface AuthorizedArtifact {
  url: string;
  expiresAt: number;
}
/** Recheck the caller's authenticated project/run grant on each authorization.
 * One 403 may refresh a revoked/expired URL; 404, local expiry and other failures terminate.
 * Return bytes to an attachment/off-origin consumer, never to executable Studio HTML.
 */
export async function downloadArtifact(
  authorize: () => Promise<AuthorizedArtifact>,
  signal: AbortSignal,
  send: typeof fetch = fetch,
  now: () => number = Date.now
): Promise<Uint8Array> {
  for (let attempt = 0; attempt < 2; attempt++) {
    let response: Response;
    try {
      const grant = await authorize();
      const url = new URL(grant.url);
      if (!Number.isFinite(grant.expiresAt) || grant.expiresAt <= now()) throw new Error("Expired");
      if (
        url.protocol !== "https:" ||
        url.hostname !== "storage.googleapis.com" ||
        url.port ||
        url.username ||
        url.password ||
        url.hash
      )
        throw new Error("Invalid URL");
      response = await send(grant.url, {
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
      });
      if (response.ok) {
        const reader = response.body?.getReader();
        if (!reader) return new Uint8Array();
        const chunks: Uint8Array[] = [];
        let bytes = 0;
        try {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            bytes += chunk.value.length;
            if (bytes > 64 * 1024 * 1024) throw new Error("Limit");
            chunks.push(chunk.value);
          }
        } finally {
          await reader.cancel();
        }
        return Buffer.concat(chunks);
      }
      await response.body?.cancel();
    } catch {
      throw new Error("Artifact download unavailable");
    }
    if (response.status !== 403 || attempt === 1) throw new Error("Artifact download unavailable");
  }
  throw new Error("Artifact download unavailable");
}
