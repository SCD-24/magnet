const LOOPBACK = 'localhost';
const RFB_LOADER_PATH = '/src/computer/rfbLoader.ts';
const NOVNC_DEPS_PATTERN = /\/node_modules\/\.vite\/deps\/@novnc_novnc\.js\?v=[\w]+/;
const HTTP_OK = 200;

export function healthTargets(manifest) {
  return manifest.services.map(({ name, ports, healthPath }) => {
    if (ports?.http === undefined) throw new Error(`${name}: missing ports.http`);
    if (!healthPath) throw new Error(`${name}: missing healthPath`);
    return { name, url: `http://${LOOPBACK}:${ports.http}${healthPath}` };
  });
}

export async function probeOnce(url, timeoutMs, fetchImpl = globalThis.fetch) {
  try {
    const response = await fetchImpl(url, { signal: globalThis.AbortSignal.timeout(timeoutMs) });
    await response.arrayBuffer().catch(() => undefined);
    return response.status;
  } catch {
    return 0;
  }
}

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
