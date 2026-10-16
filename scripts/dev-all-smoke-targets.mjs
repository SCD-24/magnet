/**
 * Pure helpers for the `Dev-all smoke` check: derive health URLs from deploy/services.yaml and
 * probe one URL.
 */
/** `localhost`, not 127.0.0.1: Vite may listen on ::1 only, while the other services bind IPv4. */
const LOOPBACK = 'localhost';

/**
 * Health URL of every manifest service.
 * @param {{ services: { name: string, ports?: { http?: number }, healthPath?: string }[] }} manifest
 *   parsed deploy manifest.
 * @returns {{ name: string, url: string }[]} one target per service, in manifest order.
 * @throws {Error} naming a service without `ports.http` or `healthPath`.
 */
export function healthTargets(manifest) {
  return manifest.services.map(({ name, ports, healthPath }) => {
    if (ports?.http === undefined) throw new Error(`${name}: missing ports.http`);
    if (!healthPath) throw new Error(`${name}: missing healthPath`);
    return { name, url: `http://${LOOPBACK}:${ports.http}${healthPath}` };
  });
}

/**
 * GET a URL once.
 * @param {string} url - URL to request.
 * @param {number} timeoutMs - abort after this many milliseconds.
 * @param {typeof fetch} [fetchImpl] - fetch implementation.
 * @returns {Promise<number>} HTTP status, or 0 on a network error or timeout.
 */
export async function probeOnce(url, timeoutMs, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(url, { signal: globalThis.AbortSignal.timeout(timeoutMs) });
    await response.arrayBuffer().catch(() => undefined);
    return response.status;
  } catch {
    return 0;
  }
}
