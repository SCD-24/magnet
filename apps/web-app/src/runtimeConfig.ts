/**
 * The values /config.js sets on `window.__MAGNET_CONFIG__` when the container starts
 * (deploy/docker/web-app.Dockerfile). Kept apart from env.ts, which reads import.meta.env and so cannot be loaded by Jest.
 * Only non-empty strings count; anything else (no file, an empty stub, a wrong type) is ignored, so the values baked
 * into the bundle at build time apply.
 * @param source - the object to read; the global scope in the app.
 * @returns the runtime values by VITE_* name.
 */
export function runtimeConfig(source: object = globalThis): Record<string, string> {
  const raw: unknown = (source as { __MAGNET_CONFIG__?: unknown }).__MAGNET_CONFIG__;
  if (typeof raw !== 'object' || raw === null) return {};
  return Object.fromEntries(
    Object.entries(raw).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1] !== '',
    ),
  );
}
