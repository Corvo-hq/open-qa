export async function checkReady(origin, config, timeout, fetcher = fetch) {
  let response;
  try {
    response = await fetcher(`${origin}/_studio/ready`, {
      headers: { authorization: `Bearer ${config.readyToken}` },
      signal: AbortSignal.timeout(Math.min(1000, timeout)),
      redirect: "error",
    });
  } catch {
    // Connection failures are expected until the child starts listening.
    return false;
  }
  if (response.status >= 500) return false;
  if (!response.ok) throw new Error(`Studio readiness rejected (HTTP ${response.status})`);
  let info;
  try {
    info = await response.json();
  } catch (error) {
    if (error?.name === "AbortError" || error?.name === "TimeoutError") return false;
    throw new Error("Incompatible Studio handshake: invalid JSON");
  }
  for (const field of ["protocol", "fingerprint", "instanceId"])
    if (info?.[field] !== config[field])
      throw new Error(`Incompatible Studio handshake: ${field} mismatch`);
  return true;
}

export function waitForExit(child) {
  if (child.exitCode !== null || child.signalCode) return Promise.resolve();
  return new Promise((resolve) => child.once("exit", resolve));
}
