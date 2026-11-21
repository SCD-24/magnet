/**
 * Host paths for Compose bind mounts in dev:all. A value under a bind mount's container path names
 * a folder the container sees but a host process does not, so it is rewritten to the folder's host
 * path. Bind sources are `.`, `/` or `$` prefixed (see `compose.volumes` in deploy/services.yaml);
 * named volumes are not handled here. Performs no I/O.
 */
import path from 'node:path';
import { interpolate } from './dev-all-env.mjs';

/** `src:dst[:opts]`; the source may hold `:-` in `${VAR:-default}`, so the container path is anchored. */
const VOLUME_SPEC = /^(.+?):(\/[^:]*)(?::[^:]*)?$/;
const BIND_SOURCE = /^[./$]/;

/**
 * Remainder of `value` below `mountPath`, or undefined when it is not at or under it.
 * @param {string} value - candidate path.
 * @param {string} mountPath - container mount path.
 * @returns {string | undefined} the relative rest ('' when equal).
 */
export function restUnder(value, mountPath) {
  if (value === mountPath) return '';
  const prefix = mountPath.endsWith('/') ? mountPath : `${mountPath}/`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : undefined;
}

/**
 * Host path for a value under a bind mount of the service, or undefined when no bind mount holds it.
 * A `src:dst[:opts]` source is relative to the deploy/compose directory and may use `${VAR:-default}`
 * against .env, as Compose resolves it.
 * @param {string} value - env value, already interpolated.
 * @param {any} svc - manifest service.
 * @param {{ composeDir: string, dotenv: Record<string, string> }} ctx - absolute deploy/compose path
 *   and parsed .env.
 * @returns {string | undefined} host path.
 */
export function bindMountHostPath(value, svc, ctx) {
  for (const spec of svc.compose?.volumes ?? []) {
    const match = VOLUME_SPEC.exec(spec);
    if (match === null || !BIND_SOURCE.test(match[1])) continue;
    const [, source, mountPath] = match;
    const rest = restUnder(value, mountPath);
    if (rest === undefined) continue;
    const hostDir = path.resolve(ctx.composeDir, interpolate(source, ctx.dotenv));
    return path.join(hostDir, rest);
  }
  return undefined;
}
