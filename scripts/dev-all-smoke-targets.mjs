/**
 * Pure helpers for the `Dev-all smoke` check: derive health URLs from deploy/services.yaml,
 * probe one URL and check the web-app's noVNC module.
 */
/** `localhost`, not 127.0.0.1: Vite may listen on ::1 only, while the other services bind IPv4. */
const LOOPBACK = 'localhost';
/** The module that dynamically imports noVNC; requesting it makes Vite pre-bundle @novnc/novnc. */
const RFB_LOADER_PATH = '/src/computer/rfbLoader.ts';
/** Vite rewrites the bare `@novnc/novnc` import to this pre-bundled dependency URL. */
const NOVNC_DEPS_PATTERN = /\/node_modules\/\.vite\/deps\/@novnc_novnc\.js\?v=[\w]+/;
const HTTP_OK = 200;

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

/**
 * Fetch the web-app's rfbLoader module from a running Vite dev server, then the pre-bundled noVNC
 * dependency it imports. A pre-bundling failure (issue #406) kills the dev server, so the second
 * request fails.
 * @param {string} baseUrl - dev server origin, e.g. `http://localhost:5173`.
 * @param {number} timeoutMs - abort each request after this many milliseconds.
 * @param {typeof fetch} [fetchImpl] - fetch implementation.
 * @returns {Promise<{ ok: boolean, detail: string }>} outcome with a one-line description.
 */
export async function checkNovncModule(baseUrl, timeoutMs, fetchImpl = globalThis.fetch) {
  const loaderUrl = `${baseUrl}${RFB_LOADER_PATH}`;
  try {
    const signal = () => globalThis.AbortSignal.timeout(timeoutMs);
    const loader = await fetchImpl(loaderUrl, { signal: signal() });
    const depsPath = (await loader.text()).match(NOVNC_DEPS_PATTERN)?.[0];
    if (loader.status !== HTTP_OK || !depsPath) {
      return {
        ok: false,
        detail: `${RFB_LOADER_PATH} -> ${loader.status}, no pre-bundled noVNC import`,
      };
    }
    const deps = await fetchImpl(`${baseUrl}${depsPath}`, { signal: signal() });
    await deps.arrayBuffer().catch(() => undefined);
    return { ok: deps.status === HTTP_OK, detail: `${depsPath} -> ${deps.status}` };
  } catch (error) {
    return {
      ok: false,
      detail: `request failed: ${error instanceof Error ? error.message : error}`,
    };
  }
}
