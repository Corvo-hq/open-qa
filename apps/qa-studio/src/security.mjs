import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export function createSession(projectId) {
  return {
    projectId,
    instanceId: randomBytes(16).toString("hex"),
    key: randomBytes(32).toString("hex"),
    nonce: randomBytes(32).toString("hex"),
    consumed: false,
  };
}
export function cookieName(session) {
  return `cv-studio-${session.instanceId}`;
}
function sign(session, value) {
  return createHmac("sha256", session.key).update(value).digest("base64url");
}
function equal(a, b) {
  return (
    typeof a === "string" &&
    typeof b === "string" &&
    Buffer.byteLength(a) === Buffer.byteLength(b) &&
    timingSafeEqual(Buffer.from(a), Buffer.from(b))
  );
}
export function exchangeNonce(session, nonce, now = Date.now()) {
  if (session.consumed || !equal(session.nonce, nonce)) return null;
  session.consumed = true;
  const body = Buffer.from(
    JSON.stringify({
      instanceId: session.instanceId,
      projectId: session.projectId,
      expires: now + 8 * 3600000,
    })
  ).toString("base64url");
  return `${body}.${sign(session, body)}`;
}
export function verifyCookie(session, value, now = Date.now()) {
  if (!value || value.length > 2048) return false;
  const [body, signature, extra] = value.split(".");
  if (extra || !equal(sign(session, body), signature)) return false;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString());
    return (
      payload.instanceId === session.instanceId &&
      payload.projectId === session.projectId &&
      payload.expires > now
    );
  } catch {
    return false;
  }
}
export function trustedRequest(host, origin, site, port) {
  const expected = `127.0.0.1:${port}`;
  return (
    host === expected &&
    (!origin || origin === `http://${expected}`) &&
    (!site || site === "same-origin" || site === "none")
  );
}
